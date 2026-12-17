# Simulator backlog: a planet's history (2026-12-14)

On 2026-12-14 you asked to build into the simulator everything with a tangible visual effect: plate tectonics as an optional piece, volcanism over time, weathering, crustal uplift, very dry and very wet periods with floods, impacts through history, and more. This backlog lists those items. Each says what it makes visible, what it does to **lakes and rivers** (the current focus), where it fits in the plan ([SIMULATION_HYDROLOGY_PLAN_2026-12-14.md](SIMULATION_HYDROLOGY_PLAN_2026-12-14.md)), and what the studio would set. Each is a switchable piece of the planet's history.

**What exists today.** The tectonics are *kinematic*. World-anchored provinces (mountain belts, ranges, plateaus, basins, swells, domes, hill country) rise on age-dependent schedules over 20 Myr. Rock hardness, bedding and caprock control erosion. There are no moving plates, no faults, no volcanoes, no impacts, and no climate history beyond one step into a colder "Quaternary". Climate: the game's temperature and humidity, lapse rate, orographic rain, dry cold air, a Budyko water balance, and pluvial cooling for erosion.

**Design rule for all of it.** Every item is a *process over time*, not a stamp. It is configured as a history the studio can set (when, how strong, where or how often). Erosion then degrades old features and leaves young ones fresh. Each process that makes a landform also writes a **landform-feature record** (gorge, fault scarp, crater rim, lava front, shoreline...), the extension point for the complex-terrain carve lab.

Legend: **L** = makes or removes lakes, **R** = shapes rivers, phase = where it fits.

## 1. Tectonic regime (config: `plates` / `stagnant-lid` / `none`)

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| Plate kinematics lite: rigid plates rotating about Euler poles; boundary types from relative motion | belts where plates converge, rifts where they part, strike-slip zones; the existing provinces become *outputs* of the plates rather than inputs | both | after P5 (own track); keep provinces as a fallback |
| **Rifts**: graben subsidence + rift-shoulder uplift + half-graben tilt | long, deep, narrow rift lakes (Tanganyika, Baikal: the deepest lakes on Earth), escarpments, rivers draining *away* from rift shoulders | **L** **R** | P3 needs the lake-keeping; the rift itself lives in this track |
| **Normal faults** (basin and range) | tilted fault blocks, triangular facets, alluvial fans at range fronts, lakes ponded against the hanging wall | L R | tectonics track |
| **Strike-slip faults** | offset and beheaded rivers, shutter ridges, sag ponds, pull-apart lakes (Dead Sea type) | **L** **R** | tectonics track |
| **Thrust fronts and foreland basins** | ridge-and-valley country (Appalachians), water gaps, trellis drainage, wide foreland rivers | R | tectonics track |
| Fault scarps across rivers | knickpoints, waterfalls, gorges migrating upstream | R | P5 (knickpoints) + track |
| Tilting and doming | drainage reversal, river capture, antecedent gorges through rising ridges | R | uses the existing uplift; capture is P5 |
| Stagnant lid (no plates) | volcanism-dominated relief: broad shields, lava plains, few long belts | both | track |
| Erosional and flexural isostasy | peaks rise as valleys are cut; basins sink under sediment; forebulges | R | P2 (glacial isostasy first; same solver) |
| Dynamic topography | very broad swells and basins tilting whole river systems | R | track (existing swells approximate it) |

## 2. Volcanism through history (config: activity curve over time, style mix, regions or hotspots)

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| **Calderas** (collapse after large eruptions) | caldera lakes (Crater Lake, Toba), ring-fault cliffs, resurgent domes | **L** | P4 (plan) |
| **Maars** | round, deep, steep-walled maar lakes in fields (Eifel) | **L** | P4 |
| Stratovolcanoes | cones with radial drainage; old ones dissected into radial ridges and amphitheatre valleys | R | P4 |
| Shield volcanoes | broad domes, lava-tube plains; old ones cut by deep amphitheatre-headed valleys (Hawaii) | R | P4 |
| **Lava flows** over time | lava-dammed lakes, rivers pushed to the flow's edge, waterfalls over flow fronts; *inverted relief* (old lava-filled valleys become ridges) | **L** **R** | P4 + history |
| Flood basalts (traps) | stepped plateaus with cliff-and-bench canyon walls, columnar cliffs; canyons with waterfalls | R | P4; benches feed the carve lab |
| Cinder-cone fields | dotted cones, small lava fields, closed basins | L | P4 |
| Volcanic necks and dikes | resistant spires and wall-like ridges after erosion | | P4 (hardness field) |
| Ash blankets | smooth mantled hills, fertile soils, quickly gullied (badland-like) | R | history |
| Old vs recent | the activity curve decides what is fresh and what is worn down | | config |

## 3. Impact cratering (config: flux over time, e.g. heavy early bombardment then decay; size-frequency law)

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| Simple craters (bowl, raised rim, ejecta) by Pike morphometry | round crater lakes (Pingualuit, Bosumtwi) | **L** | P4 |
| Complex craters (central peak, terraces, flat floor) | ring lakes around central uplifts (Manicouagan), peak-ring basins | **L** **R** | P4 |
| Degradation by age | old craters as faint rings, filled basins, annular drainage; young ones crisp | L R | P4 (erosion does it) |
| Ejecta blankets and secondary chains | hummocky aprons, chains of small pits | L | P4 |
| Impact breccia hardness | rims and peaks harder or softer than the country rock | | P4 |

## 4. Climate history (config: a timeline of segments; P2 builds the schema)

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| Ice ages | see P1/P2 | **L** **R** | **P2** |
| **Pluvial periods** (wet phases in dry basins) | huge pluvial lakes in closed basins that later dry out: stepped *ancient shorelines* on hillsides, salt flats and playas (Bonneville), deltas high above the basin floor | **L** | P2 (schema) + P3 (lake levels and shorelines) |
| **Arid periods** | dune fields that dam rivers (dune-dammed lakes), deflation pans, desert pavements, rivers that end in the desert | **L** **R** | P2/P3 |
| **Wet-dry cycles and river terraces** | aggradation in one phase, incision in the next: flights of river terraces, a strong visual of valleys | **R** | P2 + P5 |
| **Megafloods** (outbursts of ice-dammed or landslide-dammed lakes) | scablands: anastomosing dry channels, dry falls, giant current ripples, plunge pools, spillway canyons | **L** **R** | P2 (ice-dammed lakes come from P1/P2 ice) |
| Monsoon and storminess (discharge variability) | wider, more braided channels; flashy desert rivers; big alluvial fans | **R** | P5 (river type uses variability) |
| Sea-level history (glacio-eustatic, about −120 m in glacials on Earth) | drowned river valleys (rias), fjords flooded after the ice, raised beaches, marine terraces, deltas building out | **L** **R** | P2 |

## 5. Weathering, soils, rock type

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| Chemical weathering by climate (regolith depth from temperature and rain) | tropics: deep saprolite, rounded convex hills, inselbergs and tors; cold and dry: thin soils, angular slopes | R | after P3 (hillslope); feeds the realism guard |
| **Karst** (limestone lithology) | sinkhole lakes in fields (Florida), disappearing rivers, poljes with seasonal lakes, gorges, tower karst; **travertine-dammed lake chains** (Plitvice) | **L** **R** | P3 (lakes) + lithology map |
| Duricrusts (laterite, calcrete) | caprock-like flat tops, mesas and breakaways in old landscapes | R | lithology track |
| **Periglacial**: frost cracking (peaks at mean annual −8 to −3 °C), solifluction, patterned ground | scree and talus, blockfields, smoothed slopes; tors | R | **P1** (frost cracking is cheap; it lowers threshold slopes and feeds debris) |
| **Permafrost and thermokarst** | thermokarst lakes covering 10–40 % of some Arctic lowlands, often oriented by wind; drained-lake basins; pingos | **L** | **P3** (largest single lake source for tundra windows) |
| Exfoliation | granite domes and slabs | | lithology track |
| Salt tectonics | salt domes, collapse sinks, salt lakes | L | track |

## 6. Mass wasting

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| **Large landslides and rock avalanches** (frequency from slope, relief, quakes, deglaciation) | **landslide-dammed lakes** (Sarez), hummocky deposits, scars; rivers pushed aside | **L** **R** | **P3** |
| Paraglacial slope failure after ice retreat | trough walls relax, talus aprons, rock-avalanche lakes in fresh glacial valleys | L | P1/P2 (ice-free walls fail in the next step) |
| Debris flows | fans at valley mouths, levees, boulder fields | R | P5 |
| Deep-seated slope creep | doubled ridges, uphill-facing scarps, ridge-top ponds | L | after P5 |

## 7. Rivers and lakes as processes (the focus; mostly P3/P5)

| Item | Visible result | Phase |
|---|---|---|
| Lake infilling from deltas (sediment trapping) | lakes shrink from their inflows; delta fans; small lakes filled to bogs (with mires) | **P3** |
| Lake level from water balance | closed salt lakes, shorelines, playas; open freshwater lakes | P3 |
| **Kettle lakes** (buried dead ice melting out of outwash and moraine) | dozens of small round lakes in moraine country | **P1/P2** (debris model + retreat) |
| Moraine-dammed lakes | lakes behind terminal moraines | **P1** (debris) |
| Ice-dammed and proglacial lakes | lakes against the ice margin; flat lake-clay plains after (Finland's clay plains) | P2 |
| Oxbow lakes, meander migration and cut-offs | meander belts, oxbows, scroll bars | P5 (finer corridor level) |
| Avulsion, deltas, levees, crevasse splays | distributary deltas, abandoned channels, levee-backed swamps | P5 |
| Knickpoint migration, waterfalls, gorges | waterfalls retreating into gorges (Niagara), hanging valleys after ice | P5 + P1 (hanging valleys) |
| River capture | elbows of capture, wind gaps, beheaded streams | P5 |
| Bedrock vs alluvial channels; boulder steps | reference photos 1 and 4 | P5 |
| Coastal lagoons behind spits and barriers | lagoons, barrier islands, tidal inlets | coast track |
| Beaver and peat pools | many tiny ponds in boreal valleys and mires | P6 (micro, game side) |

## 8. Coast

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| Wave erosion and cliffs | sea cliffs, wave-cut platforms, stacks and arches (carve records) | | coast track |
| Longshore drift | spits, barriers enclosing lagoons, tombolos | **L** | coast track |
| Deltas and estuaries (with sea level) | bird's-foot and fan deltas, estuaries in drowned valleys | **R** | P2 + P5 |
| Reefs and atolls (warm shallow seas) | lagoons, fringing reefs | L | coast track |

## 9. Biota

| Item | Visible result | L/R | Phase |
|---|---|---|---|
| Vegetation cover controls erodibility and river style | without plants, braided sheet-flood rivers; with forest, single-thread channels and stable banks | **R** | P5 (river type) |
| Peat growth and mires | already in (wetness and mires); peat-dammed pools, raised bogs | L | P6 |

## Order I recommend

1. **P1 (now): ice as a physical layer.** Also add cheap items that belong to the same physics: moraine-dammed lakes (debris), frost cracking, paraglacial wall relaxation, hanging valleys, and the kettle-lake mechanism, recorded for P2.
2. **P2: the climate-history schema.** Ice ages first, built as a general timeline. Pluvial and arid periods, sea level, and megafloods from ice-dammed lakes use the same schema, so they come next on it.
3. **P3: lakes kept by physics.** Lake infilling, then the lake sources ranked by how many lakes they make: glacial (P1), thermokarst, karst, landslide dams, kettles, pluvial and closed basins.
4. **P4: starting features and events through history:** craters by impact flux over time, calderas, maars, lava flows and dams, cones.
5. **P5: rivers.** Terraces, knickpoints and waterfalls, capture, braided and meandering by discharge variability and vegetation, deltas.
6. **Tectonics track (own phase after P5): plates, rifts, faults, stagnant lid.** It changes *where* belts and basins are rather than how rivers and lakes behave, so it is the least urgent for water. Rift and fault lakes are the exception: the P3 lake machinery will be ready for them.

Throughout: each item gets a lab metric (what to count) and, where possible, a real-world yardstick, like the P0 baseline. The terrain realism guard (P0 report, section 7) is checked on every run.

## Later: large planets (500+ km radius), oracle delivery and detail split (noted 2026-12-15, revisit)

Raised by the owner; not scheduled. At 500 km radius the current whole-planet atlas grows to about 1.6 GB at
today's ~200 m cells (16x the 131 km planet's ~100 MB), too large to send to a web app at once.

- **Streaming oracle (option).** Send the coarsest one or two levels whole (L0, a coarse L1). Stream finer levels as
  tiles keyed by (face, level, i, j), each holding the difference from its parent's interpolated ground, so a
  missing tile falls back to the parent. Static files or one byte-range pack (PMTiles-like) need no compute
  backend; a backend only for generating planets from the studio. The fine windows' atlas header (face, log2 N,
  offset, size, halo, layer) is the seed of the page table this would need.
- **Open question first: how much detail the oracle carries at all.** The owner expects the finer detail to be
  realtime procedural. Decide the split (oracle down to which scale, procedural below it) before designing any
  streaming. Water must stay consistent with whatever the procedural detail draws: today's lesson (2026-12-15,
  diagonal dams) is that water is only right if it is solved on the ground the game actually draws.
- **Generation at that size** cannot run the finest level whole: per-tile runs bounded by the parent (as
  `run_region`), with drainage, lake levels and rivers agreeing across tile seams (parent routing as boundary
  condition, overlapping halos or a stitching pass). This, not delivery, is the hard part.
- **Keep the door open now:** windows and water records addressed by (face, level, position); simulator settings
  as configuration; the simulator radius-agnostic.
