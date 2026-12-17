# Simulation hydrology, step P0: the lab and its baseline (2026-12-14)

This report covers step P0 of [SIMULATION_HYDROLOGY_PLAN_2026-12-14.md](SIMULATION_HYDROLOGY_PLAN_2026-12-14.md). P0 is a lab that runs the simulator on a fixed set of test sites and measures its lakes, rivers, ice and terrain against real-world figures. It ends with the baseline (today's t18c physics, unchanged) and the proposal for P1/P2 (ice and ice ages). Nothing has been committed. t18, t18f, l1-t18 and the fallback tag are untouched.

## In short

- **The lab works and it is cheap.** Running the whole 20-million-year planet (L0) takes 7 minutes. The 14 test windows at 256 m take 3 minutes more. Measuring and drawing take seconds. The windows match the whole-planet L1 within a few percent (relief −2.5 %, slope −6 %, river length −4 %), so they can stand in for the 95-minute whole-planet run while we iterate.
- **Recording changes nothing.** A lab run with the recorder on gives the same terrain as `l0-t18c`, checked bit for bit on every exported field.
- **Lakes: the simulator makes few, and the final clean-up removes almost all of them.** Across the 18,490 km² of window land, the simulator makes 202 lakes (0.24 % of the land). After `fill_shallow`, 4 are left (0.008 %). At the world-average density there would be about 199 lakes of 0.1 km² or more on that much land. The simulator makes 33 of that size and 3 survive. Formerly glaciated lowland like Finland has about 10 % water.
- **Ice: one step change, no ice ages, and glaciers that cannot dig.** At 17.4 Myr ice jumps from 22 % to 37 % of the land and then slowly shrinks. Nothing comes out from under the ice in the last 2 Myr, so there are no fresh glacial basins. Ice is routed like water, as tongues along river lines, and its erosion is added to the river's, so it cannot cut below its outlet. Only 2 lakes in the windows come from glacial scour, at most 3.4 m deep. Real overdeepenings are tens of metres to more than 100 m deep.
- **Rivers: canyon and "transitional" types dominate, steep torrents are nearly absent.** By length: steep 1.3 %, canyon 32 %, braided 7.5 %, meandering 20 %, transitional 39 %. Cascades: 0 km in the windows. On 22–65 % of river length (by class), the valley floor is narrower than two cells. The reference photos 1–2 (forest cascade, alpine torrent) are below what 256 m cells and a 0.25 m³/s river threshold can see. That is a limit of resolution, not only of physics.
- **Tundra is wrong.** Windows at −12 °C are 65–100 % under ice today. Real tundra at that temperature, such as Utqiaġvik (about −11 °C a year), is ice-free. The cause is the fixed ±10 °C seasonal swing everywhere: high-latitude continental summers are much warmer than that, so snow melts.
- **Terrain realism has a recorded baseline**, so later steps can be checked against it statistically (section 7).

## 1. What the lab is

| Piece | File | What it does |
|---|---|---|
| Recorder | `oracle/labrec.py` | Watches `lem.evolve` without changing it. It records a time series (ice share, warm-based ice, lakes, ice limit by hemisphere, mean land height, glacial share of erosion), ice/lake frames every 10 steps, and maps of total erosion by process (fluvial, glacial, lateral, threshold slope, diffusion), deposits, years under ice and under lakes, and the terrain just before `fill_shallow`. |
| Hooks | `oracle/lem.py`, `oracle/levels.py`, `run_level0.py` | An optional `recorder=` argument. Without it, the run is the same as before; the command line is unchanged. |
| Test sites | `oracle/labsites.py` → `lab_sites.json` | 14 windows, chosen by rules from the game's climate and provinces rather than by hand: your two sites (black32, purple31) plus 2 each of dry basins, plateau canyons, alpine, glacial lowland, tundra lowland and temperate hills. Each is 49 km of core, at least 66 km from the others, rarest class picked first. |
| Measurements | `oracle/hydrometrics.py` | Lakes "made" (before `fill_shallow`) and "kept" (after): area, depth, volume, shape, origin (glacial scour, sediment dam, tectonic basin, closed basin). Size-law exponent by maximum likelihood. River type along every river. Ice history. Erosion budget. Terrain relief and slope statistics. |
| Runner | `run_lab.py` + `lab_scenarios/*.json` | A scenario file describes the run (input, L0 arguments, windows, recording rate). Output goes to `spherecraft-erosion-data/oracle/lab/NAME/`: `metrics.json`, `lakes.csv`, the runs, logs. |
| Pictures | `lab_report.py` | Ice on the globe through time, ice history, one sheet per site (four maps and a ground view), lake sizes against Earth, river types by class. |
| Cross-check | `lab_fidelity.py` | Compares each lab window with the same area cut from the whole-planet L1. |
| Tests | `tests/test_lab.py` | The recorder does not change the run; erosion is split correctly by process; the size-law fit recovers a known exponent; flow accumulation is correct on a tree. All 53 oracle tests pass. |

Scenarios are JSON, so the studio can write them later. Every number in this report comes from `lab/baseline-t18c/metrics.json`.

**Timing (this Mac):** L0 with the recorder takes 430 s. The 14 windows plus metrics take 178 s (4 jobs × 2 threads). Pictures take 4 s.

## 2. Pictures

### Ice through time (whole planet)

![ice on the globe](simhydro_2026_12_14/globe_ice.png)

The frames run from 10 Myr to today (20 Myr). Ice is white where it lies today and pale blue where it has been. The polar ice spreads in one step at 17.4 Myr, when the Quaternary switch drops the temperature by 5 °C, and then sits still. Its margin is a smooth line set by temperature, with tongues down valleys.

![ice history](simhydro_2026_12_14/ice_history.png)

Top: share of land under ice, and the share that is warm-based (the only ice that erodes). Bottom: how far towards the equator ice reaches in each hemisphere. There are no glacial cycles and no retreats. After the switch, warm-based ice falls: the colder climate makes more of the ice frozen to its bed.

### Test sites

Each sheet shows, from left to right: kept lakes and rivers coloured by type; lakes made (orange) against kept (blue); total glacial erosion (log scale); years under ice (blue to white, today's ice white). Below is a ground view from 4 km up the largest river, 250 m above it, looking downstream.

**Glacial lowland (−4 °C).** Ice once covered the north-west. 59 small lakes are made and 1 is kept. Glacial erosion follows dendritic lines because ice is routed along the drainage rather than spreading as a sheet. In the ground view, the river is a soft blue band on a 256 m grid.

![glacial lowland 1](simhydro_2026_12_14/site_glacial_lowland1.png)

**Tundra lowland (−7 °C).** The northern half is under ice today. Valley glaciers reach out as one-cell white lines along the rivers. Real ice margins are lobes, not threads.

![tundra lowland 2](simhydro_2026_12_14/site_tundra_lowland2.png)

**Temperate hills (18 °C).** A made lake of a few km² in the central basin is filled away by `fill_shallow`. This is the mechanism that removes almost all lakes.

![temperate hills 1](simhydro_2026_12_14/site_temperate_hills1.png)

**Alpine (8 °C).** There is one small ice cap. The rivers carrying 0.25 m³/s or more are almost all outside the mountains, so steep mountain streams do not appear at all at this resolution.

![alpine 2](simhydro_2026_12_14/site_alpine2.png)

**Plateau canyons** and **your site black32**:

![plateau canyons 1](simhydro_2026_12_14/site_plateau_canyons1.png)
![black32](simhydro_2026_12_14/site_black32.png)

### Lakes against Earth

![lake sizes](simhydro_2026_12_14/lake_sizes.png)

Each point counts the lakes at least that large across all 14 windows. The dashed line is Earth's average lake density (HydroLAKES) on the same land area. The dotted line is three times that, which is about right for formerly glaciated lowland. Made lakes (blue) fall short of Earth by a factor of 6 at 0.1 km². Kept lakes (orange) fall short by a factor of 60.

### River types

![river types](simhydro_2026_12_14/river_types.png)

## 3. Baseline numbers

### Whole planet (L0, 1024 m cells, 144,210 km² of land)

| Measure | Value |
|---|---|
| Lakes made / kept | 106 / 5 |
| Lake share of land, made / kept | 0.093 % / 0.015 % |
| Deepest made / kept lake | 39.9 m / 3.0 m |
| Ice on land today; largest; smallest (last 2.6 Myr) | 34 % ; 37 % ; 22 % |
| Land ever glaciated / deglaciated by today | 40 % / 5 % |
| When the deglaciated land came out from under ice (median) | 2.0 Myr ago |
| Ice retreats during the Quaternary | 0 |
| Ice reaches today (north / south) | 32.6° / −24.8° |
| Total erosion over 20 Myr, mean over land: threshold slopes / fluvial / lateral / glacial / diffusion | 2.98 / 1.92 / 0.68 / 0.39 / 0.005 km |
| River length (Q ≥ 0.25 m³/s) | 6,158 km |

The erosion budget is worth noting. The threshold-slope rule, which caps hillslope steepness, removes more rock than rivers do. Glacial erosion is a fifth of fluvial erosion. The terrain's character comes mostly from rivers plus the threshold rule; ice has had little say.

### Windows by class (L1, 256 m cells)

| Class | Land km² | Lakes made (n / % land) | Lakes kept (n / % land) | Deepest made (m) | Glacial-scour lakes | Ice today / ever / deglaciated (% land) | River km | Steep / canyon / braided / meandering / transitional (% length) | Floor under 2 cells (share, Q ≥ 1) |
|---|---|---|---|---|---|---|---|---|---|
| owner (black32, purple31) | 2581 | 15 / 0.31 | 0 / 0 | 1.1 | 0 | 0 / 0 / 0 | 134 | 0 / 31 / 2 / 15 / 52 | 0.61 |
| dry basins | 2929 | 1 / 0.00 | 1 / 0.001 | 0.2 | 0 | 9 / 14 / 8 | 77 | 0 / 70 / 5 / 5 / 20 | 0.37 |
| plateau canyons | 3953 | 47 / 0.24 | 0 / 0 | 19.0 | 0 | 0 / 0 / 0 | 310 | 0 / 28 / 0 / 25 / 46 | 0.37 |
| alpine | 1677 | 1 / 0.00 | 0 / 0 | 1.3 | 0 | 2 / 4 / 3 | 33 | 1 / 84 / 3 / 1 / 12 | 0.47 |
| glacial lowland | 1889 | 59 / 0.27 | 1 / 0.008 | 3.4 | 2 | 21 / 34 / 18 | 175 | 6 / 17 / 24 / 27 / 26 | 0.61 |
| tundra lowland | 1958 | 58 / 0.26 | 1 / 0.017 | 11.1 | 0 | 65 / 69 / 2 | 116 | 0 / 5 / 19 / 42 / 33 | 0.22 |
| temperate hills | 3504 | 21 / 0.49 | 1 / 0.029 | 3.8 | 0 | 0 / 0 / 0 | 243 | 1 / 44 / 3 / 9 / 43 | 0.65 |
| **all windows** | **18,490** | **202 / 0.24** | **4 / 0.008** | 19.0 | 2 | | **1,087** | **1.3 / 32 / 7.5 / 20 / 39** | |

Made lakes are mostly tiny. The median depth is 0.47 m, the 90th percentile 2.5 m, the deepest 19 m. The median shoreline development (shore length against a circle of the same area) of lakes ≥ 0.5 km² is 2.0. Fitted size-law exponent for made lakes ≥ 0.2 km²: τ = 1.69 ± 0.16, from only 19 lakes. Median river slope is 0.4–1.2 % by class. In the windows, no river length is steeper than 6.5 % (cascades).

## 4. Against the real world

| Measure | Earth | Baseline | Source |
|---|---|---|---|
| Lake share of land | 3.7 % of non-glaciated land (lakes ≥ 0.002 km²) | made 0.24 %, kept 0.008 % (windows; lakes are at least one 256 m cell, about 0.066 km²) | Verpoorter et al. 2014, GRL 41 |
| Formerly glaciated lowland | Finland: about 10 % inland water, about 57,000 lakes > 1 ha | glacial lowland windows: made 0.27 %, kept 0.008 % | Statistics Finland; SYKE |
| Number of lakes ≥ 0.1 km² on 18,490 km² of land | about 199 at the world-average density (1.43 M lakes on 1.33 × 10⁸ km²); about 600 for glaciated lowland | made 33, kept 3 | Messager et al. 2016, Nat. Comm. (HydroLAKES) |
| Lake size law, exponent τ | 2.14 for lakes ≥ 0.46 km² (fewer small lakes than the law predicts below that) | made 1.69 ± 0.16 (n = 19, too few lakes to judge) | Cael & Seekell 2016, Sci. Rep. (+ 2017 corrigendum) |
| Typical lake depth | count-mean depth 3.9 m for lakes ≥ 10 ha | made: median 0.47 m, 90th percentile 2.5 m | HydroLAKES |
| Glacial overdeepenings | tens of metres to more than 100 m below the outlet; limited on adverse slopes steeper than about 1.2–1.7 × the ice surface slope (supercooling) | 2 glacial-scour lakes in the windows, deepest 3.4 m | Cook & Swift 2012, Earth-Sci. Rev.; Haeberli et al. 2016 |
| Glacial erosion law | erosion ∝ sliding speed^l: l ≈ 2 at one glacier; lower in global compilations | ice erosion is added to river erosion and cannot cut below its outlet | Herman et al. 2015, Science; Cook et al. 2020, Nat. Comm. |
| Ice-age rhythm | 41 kyr cycles until about 1 Ma, then about 100 kyr sawtooth cycles with about 10 kyr terminations; the last deglaciation ended about 11.7 ka | one step at 17.4 Myr; no cycles | Lisiecki & Raymo 2005, Paleoceanography |
| Channel types by slope | cascade > 6.5 %, step-pool 3–6.5 %, plane-bed 1.5–3 %, pool-riffle < 1.5 % | steep (≥ 3 %) 1.3 % of length; cascades 0 km in the windows | Montgomery & Buffington 1997; Wohl & Merritt 2005 |
| Braided against meandering | braided above S = 0.06 Q^−0.44 (Q in ft³/s), which is about 0.0125 Q^−0.44 in m³/s (my conversion) | braided 7.5 % of length; used as the braided threshold with Q_bankfull = 3 × mean Q | Leopold & Wolman 1957, USGS PP 282-B |

## 5. Why lakes and rivers fall short (causes found by the lab)

1. **`fill_shallow` removes the lakes.** It fills every hollow shallower than 2 m or smaller than 4 cells. It turned 202 lakes into 4 in the windows and 106 into 5 on the globe. The hollows it removes are a mix of real basins and grid noise. The simulator does not record which is which, so the clean-up cannot tell them apart.
2. **Ice cannot dig basins.** Glacial erosion is added as extra drainage area in the stream-power law. Like river erosion, it can only lower the bed down to the outlet. No overdeepenings means no rock-basin lakes, the lake type that fills Finland, Canada and the Alps.
3. **No ice ages, so no fresh glacial ground.** Real glaciated lowlands came out from under the ice about 12,000 years ago. Their basins, moraines and eskers are still fresh, and few lakes have had time to fill with sediment. In the baseline, the deglaciated land was last under ice about 2 Myr ago.
4. **Ice is routed like water.** It flows down the drainage as one-cell tongues, not as a sheet that spreads, overrides divides and leaves lobes, moraines and outwash. That shows as the threads in the tundra and glacial-lowland sheets.
5. **The fixed ±10 °C seasonal swing** puts −12 °C tundra under ice and makes cold-based ice too common.
6. **Rivers are seen at 256 m.** Steep torrents (references 1–2) and channel form (point bars, braids, oxbows in reference 3) are smaller than a cell. Physics can decide which type a river is and where it is, but the game needs sub-grid geometry to show it (P5/P6).

## 6. Fidelity: lab windows against the whole-planet L1

9 of 14 windows lie on one cube face and could be compared with the same area cut from `l1-t18`. The other 5 cross face edges, and the cutter does not handle that yet.

| Measure (mean of 9 windows) | Lab window | Whole planet | Difference |
|---|---|---|---|
| Relief within 2 km, median | 718 m | 736 m | −2.5 % |
| Slope, median | 0.207 | 0.221 | −6 % |
| Slope, 90th percentile | 0.607 | 0.615 | −1 % |
| River length per window | 88 km | 92 km | −4 % |

The windows are slightly smoother than the whole-planet run, and the gap is small and consistent. Comparisons between scenarios should be made window against window.

## 7. Terrain realism guard

You asked to keep t18's level of realism while letting ranges, hills and plateaus move. The guard is therefore statistical: every later scenario is measured the same way and compared with these bands. The bands are my proposal; tell me if you want them tighter or looser.

| Measure (L0, whole planet) | Baseline | Proposed band |
|---|---|---|
| Relief within 2 km, p10 / p50 / p90 | 35 / 347 / 1146 m | p50 and p90 within ± 15 % |
| Slope p50 / p90 | 0.059 / 0.281 | within ± 15 % |
| Land share plains / rolling / hilly / mountainous | 0.13 / 0.15 / 0.26 / 0.45 | each within ± 0.05 |
| Mean land height | 471 m | within ± 15 % |
| Widest warm flat (flats.py) | t18 10.7 km | at most 15 km (your limit) |

Windows (biased towards rugged classes by design): relief p50 630 m, slope p50 0.18; plains / rolling / hilly / mountainous 0.03 / 0.07 / 0.22 / 0.68.

## 8. Extension point for the complex-terrain carve lab

The `complex-terrain` branch can carve geometry a heightfield cannot hold: overhangs, sheer walls, arches, gorges. The simulator knows where such features belong physically. So the export will carry a list of **landform-feature records**, separate from the heightfield:

```json
{"kind": "gorge", "path": [[x, y, z], ...], "frame": "face-local or unit-sphere",
 "params": {"depth_m": 180, "rim_width_m": 40, "undercut": 0.3, "floor": "river"},
 "provenance": {"process": "fluvial incision through caprock", "age_kyr": 120, "rock": "hard over soft"}}
```

Candidate kinds, each from a clear simulator signal:

- slot canyon or gorge: fast incision through hard rock over soft
- waterfall or plunge pool: knickpoints, hanging valleys after ice retreat
- cliff band: where the threshold-slope rule cut hard rock over soft
- cirque headwall: ice source areas
- crater rim or caldera ring fault: starting features
- arch or land bridge: narrow fins between incising valleys
- meander cutbank: outer bends of meandering rivers

The studio can author the same records by hand. Nothing in P1/P2 depends on this. I will add the records as each process that makes them lands.

## 9. Proposal for P1 and P2: ice that moves and digs, and ice ages

### P1: ice as a physical layer

| Part | What | Why |
|---|---|---|
| Ice thickness on the same grid | Shallow-ice flow (Glen's law, n = 3) plus basal sliding where the bed is at the melting point. Solved semi-implicitly (Picard iterations, conjugate gradient on the ice-covered cells plus a margin), warm-started from the last step. | Ice spreads as a sheet, overrides low divides and stops in lobes. This replaces the water-routed tongues. |
| Mass balance | Degree-day melt; snow accumulation from the game's precipitation; **seasonal swing by latitude and continentality** instead of ±10 °C everywhere | Ice-free tundra; ice caps where climate supports them. |
| Basal temperature | A simple column estimate (thickness, surface temperature, geothermal heat) → warm- or cold-based | Cold-based ice protects the ground; warm-based ice erodes. This gives the real pattern: scoured lowlands and preserved uplands. |
| Glacial erosion | Ė = K_g · u_s^l (sliding speed; l = 1 by default, configurable up to 2), **independent of the river outlet**, with the supercooling limiter on adverse slopes | Basins form where ice converges or squeezes and stop at realistic depths, tens to more than 100 m. |
| Debris and outwash | Eroded rock moves with the ice and drops at the margin (moraine ridges where the margin dwells, till under retreating ice). Meltwater carries sediment on (outwash plains, which feed braided rivers). | Moraine-dammed lakes, ice-marginal lakes, braided outwash: the alpine-torrent and tundra photos. |
| Isostasy (optional) | Ice load depresses the land and it rebounds (elastic plate plus a relaxation time) | Tilted lake basins and raised shorelines. Low priority. |
| Validation | Halfar dome spreading (exact solution), EISMINT fixed-margin steady state, mass conservation, and the same answer at 0.5 m and 1 m game spacing in physical units | Ice physics is proven before it shapes terrain. |

Cost: one ice solve per erosion step. L0 has about 400,000 cells, of which ice covers 20–40 %. I expect +30–60 % run time at L0 and less in the windows.

### P2: ice ages as configuration

A climate history the studio can drive, for example:

```json
"climate_history": [
  {"until_myr": 17.4, "kind": "steady", "dT_C": 3.0},
  {"until_myr": 19.0, "kind": "cycles", "period_kyr": 41, "amplitude_C": 4.0, "shape": "sine"},
  {"until_myr": 20.0, "kind": "cycles", "period_kyr": 100, "amplitude_C": 6.0, "shape": "sawtooth", "termination_kyr": 10},
  {"final_interglacial_kyr": 11.7}
],
"polar_amplification": 2.0,
"seasonality": {"amplitude_C_equator": 3, "amplitude_C_pole": 20, "continentality": true}
```

The difficulty is time: L0 steps are 20 kyr, too long to resolve a 41 or 100 kyr cycle. My plan avoids simply shrinking every step:

- **Phase sampling.** Terrain changes slowly against one cycle. For each erosion step, I solve ice at a handful of phases of the cycle (for example glacial maximum, two intermediate stages, interglacial) and weight the erosion by how long each phase lasts. The cost is a few ice solves per step, not 20–100 small steps.
- **The last cycle in real time.** From the last glacial maximum (about 20 ka in the config) to today, in steps of about 1 kyr. This leaves the record that matters on screen: retreat stages, moraine lines, ice-marginal lakes, fresh basins, and 11,700 years of lake infilling.
- **Today's ice** is then only where today's climate keeps it.

Expected total cost: about 2× today's L0 run, within the doubling you allowed. I will measure it.

### What P1/P2 are expected to change in the numbers

- glacial-scour lakes in glacial-lowland windows: from 2 to dozens, depths of 10–100+ m;
- made-lake share in glaciated classes towards several percent;
- ice-free land in tundra windows;
- braided length up in outwash areas;
- the terrain guard (section 7) stays within its bands.

Lakes kept by physics instead of `fill_shallow` (P3) follows directly: a hollow is kept or filled according to its recorded origin and the sediment that reaches it. Craters and calderas come in P3 as starting features.

## 10. Caveats

- 5 of 14 windows (alpine1, both glacial lowland, both tundra) cross cube-face edges and were not cross-checked against the whole-planet run.
- River types follow my rules (section 4 sources), not a trained classifier. They are good for comparing scenarios, not for exact shares. The braided threshold assumes bankfull discharge = 3 × mean discharge.
- At 256 m: lake depths are cell means; lakes under one cell (about 0.066 km²) cannot exist; rivers below 0.25 m³/s are not typed; slope is measured over at least 1 km, so cascades rarely register.
- "Glacial scour" is decided by a rule: the lake lies mostly in once-glaciated ground, and glacial erosion at its deepest point exceeds that at its outlet by at least half the lake's depth.
- Rivers and lakes under today's ice are excluded from all counts.
- The world-average lake density line counts lakes ≥ 0.1 km² outside Antarctica and Greenland; it is a yardstick, not a target for every class.

## How to run

```sh
cd tools/erosion-oracle
PY=../../neural_terrain_lab/.venv/bin/python     # has numpy, matplotlib, Pillow
$PY run_lab.py lab_scenarios/baseline-t18c.json --jobs 4 --threads 2    # ~10 min from scratch
$PY lab_report.py baseline-t18c
$PY lab_fidelity.py baseline-t18c                                       # needs l1-t18
```

Homebrew's `python3` (3.14) has no Pillow or matplotlib. Use the virtualenv above.

## Sources

- Verpoorter, Kutser, Seekell & Tranvik 2014, *A global inventory of lakes based on high-resolution satellite imagery*, GRL 41.
- Messager, Lehner, Grill, Nedeva & Schmitt 2016, *Estimating the volume and age of water stored in global lakes using a geo-statistical approach*, Nature Communications 7: 13603 (HydroLAKES).
- Cael & Seekell 2016, *The size-distribution of Earth's lakes*, Scientific Reports 6: 29633, with 2017 corrigendum.
- Statistics Finland, area and inland water statistics; Finnish Environment Institute (SYKE), lake counts.
- Herman et al. 2015, *Erosion by an Alpine glacier*, Science 350.
- Cook, Swift, Kirkbride, Knight & Waller 2020, *The empirical basis for modelling glacial erosion rates*, Nature Communications 11: 759.
- Cook & Swift 2012, *Subglacial basins: their origin and importance in glacial systems and landscapes*, Earth-Science Reviews 115.
- Haeberli, Linsbauer, Cochachin, Salazar & Fischer 2016, *On the morphological characteristics of overdeepenings in high-mountain glacier beds*, Earth Surface Dynamics 4.
- Alley et al. 1998 (glaciohydraulic supercooling), via Cook & Swift 2012.
- Lisiecki & Raymo 2005, *A Pliocene–Pleistocene stack of 57 globally distributed benthic δ¹⁸O records*, Paleoceanography 20.
- Montgomery & Buffington 1997, *Channel-reach morphology in mountain drainage basins*, GSA Bulletin 109; slope ranges as summarised in Wohl & Merritt 2005.
- Leopold & Wolman 1957, *River channel patterns: braided, meandering and straight*, USGS Professional Paper 282-B.
