# Hydrology born in the simulation: plan (2026-12-14)

Start here when picking up the water work. It replaces the export-side approach in
[WATER_REDESIGN_2026-12-14.md](WATER_REDESIGN_2026-12-14.md): that approach re-solves water on the drawn ground
and adds noise relief. It is on hold and should not be continued.

## Owner's direction (2026-12-14)

- Rivers and lakes must come from the erosion simulation, not from an algorithm that searches for places, and not
  from tuning knobs on a derived surface. The bar is production game quality, in line with the terrain. Rivers must
  not look pasted on. "We are not even half way for rivers and lakes."
- "Make the simulator better." The simulator may have ice ages, in which the ice sheet moves down from the polar
  regions and retreats again. Any other physical fix is welcome. Doubling the run time is fine. "Just make it good."
- Test in a lab, or however I see fit. Multi-day sessions are fine.
- Later, the simulator will be run and initialised from the game studio: the user will tune its starting state and
  parameters. Starting features such as old extinct volcano calderas and asteroid craters may then form lakes in the
  process. So climate history, ice ages and starting features belong in configuration, not in constants.
- Standing rules still apply:
  - keep the t18 terrain recoverable (tag `fallback/terrain-t18f-2026-12-14`, commit `b9b9f59`; t18f and l1-t18
    stay read-only);
  - new runs and exports go to new names;
  - commit only with the owner's OK;
  - no per-site fixes;
  - the oracle stays radius-agnostic (0.5 m and 1 m game spacing, bigger planets).

## River references from the owner

The photos are in `review-shots/refs/`.

| File | What it shows | What it teaches |
|---|---|---|
| `river-ref-1-forest-cascade.png` | A steep stream in forest | Cascades and step-pools over boulders, white water, a narrow rocky slot, vegetation to the water's edge |
| `river-ref-2-alpine-torrent.png` | A torrent below a cirque | It runs straight down a debris slope in several threads over loose boulders, with no banks; scree and grass on either side |
| `river-ref-3-tundra-meanders.png` | A tundra river | Tight meanders across a wide, flat floodplain; gravel point bars on the inner bends; scattered ponds and oxbow lakes; the land around is low |
| `river-ref-4-canyon-river.png` | A river in a deep forested V-canyon | Wide, steady water with riffles, filling the valley floor from wall to wall |

The owner's point: real rivers run down hillsides, across flatlands and through canyons. Ours mostly sit on flat
ground and look pasted on.

## What was found

### Lake counts

- The oracle's own L1 output (`l1-t18`) has 55 lakes, about 263 km²: 37 with an outlet, 16 closed and 2 dry pans.
- Every lake in the game comes from the export step (`game/flowWater.mjs`). It floods each hollow in the ground the
  game draws, which is a B-spline of the nodes plus, in t20, noise relief.
  - t18f has 4,096 such lakes, which is its cap; the t20 builds have up to 16,000.
  - Only 23 of t18f's lakes sit on an oracle lake.
  - `oracle.json` reports `lakeNodes: 0`: the export passes on none of the oracle's lakes.
- The rivers are traced again in the same step. The oracle's network (receiver, `Q_m3s`, `river_width`; 16,500 km,
  472 m³/s at most) is not used in the game.

### The simulation makes far more standing water than it keeps

The run's `lake_frac` history:

| Stage | Lake nodes, share of land |
|---|---|
| Start | 6.8 % |
| Mid-run | about 0.3 % |
| Once the ice ages begin (ice share 19 % → 39 %) | 2.6 % |
| End of the run | 2.2 %, about 90,000 nodes |

- A final conditioning step, `fill_shallow` ([lem.py:110](../../tools/erosion-oracle/oracle/lem.py), called at
  line 347), fills every hollow shallower than `fill_depth` 2 m or of at most `fill_cells` 4 nodes. It filled
  76,864 nodes. Only 12,899 lake nodes remain.
- I measured the erased hollows as the exactly flat groups in `h.npy`:
  - 2,011 groups, 78,098 nodes, about 3,160 km²;
  - 214 groups of 1 km² or more (2,868 km²): 140 touch present ice, and 67 have a mean temperature above 3 °C;
  - by the fill rule, every erased hollow bigger than 4 nodes was shallower than 2 m.

### Why the simulation makes so few deep lakes

There are two physical gaps:

1. **Ice erodes as extra river water.** The ice flux is accumulated along the water's drainage, and its erosion is
   added to the stream-power area: `aeff += ICE_EROSION * warm * q_ice` ([lem.py:263-275](../../tools/erosion-oracle/oracle/lem.py)).
   Stream-power erosion fades to nothing as the slope goes to zero, so ice can never dig a basin below its outlet.
   Real glaciers do: their sliding speed comes from the slope of the ice surface and the ice's thickness, not from
   the slope of the bed. That is how they make rock basins, troughs with lakes along them, and cirque tarns.
2. **The ice never retreats.** The climate is +3 °C before `QUATERNARY` (0.87 of the history) and −5 °C after it,
   to the end of the run ([tectonics.py:171-174](../../tools/erosion-oracle/oracle/tectonics.py)). The ice only
   grows. Real lake country (Finland, Canada) is ground an ice sheet scoured and then left. The oracle has no such
   ground.

### Why the game's rivers look pasted on

- The game draws the ground as a B-spline of 200 m nodes. That smooths every valley narrower than about two nodes
  and raises narrow floors by about a third of their depth.
- The river is then cut into that surface. The surface's own form knows nothing of the river, so the water sits in
  a trench on flat or wrongly shaped ground. It does not run in a valley, gorge or floodplain of its own.

## Plan

### P0: a lab

- A test bed that runs in minutes. Candidates:
  - the L0 globe (N 256, about 800 m; 20 Myr in about 8 min) for where the ice sheets reach;
  - one face, or a window at L1 resolution, for valley glaciers and lake basins.
  - The oracle already has L3 (16 m) windows and an L4 (4 m) riverbed level (`run_site.py`, `run_riverbed.py`,
    `oracle/riverbed.py`). Reuse them for river corridors.
- A metrics script. It reports:
  - lakes: count, area, depth, size-frequency, and origin (glacial scour, moraine dam, crater, tectonic, oxbow,
    closed basin);
  - ice extent through time;
  - erosion depth maps;
  - river kilometres by type (steep, braided, meandering, canyon).
- Compare against real figures, with sources cited:
  - lake cover of formerly glaciated lowland (a few per cent up to about 10–15 %);
  - lake size-frequency, roughly a power law;
  - typical depths of cirque tarns and rock-basin and trough lakes.
- Use a fixed validation set chosen by rule: formerly glaciated lowland, mountain cirques, temperate river land,
  dry basins.

### P1: ice that behaves like ice

- Ice thickness becomes a state. It flows by the shallow-ice approximation, deformation plus sliding, down the
  slope of the ice surface. It can then flow over bed bumps and out of basins, and ice sheets can spread from domes
  across lowlands. This replaces ice routed along the water's drainage.
- Erosion goes as sliding speed to a power (about 1–2), and only where the bed is at its melting point (keep the
  existing warm/cold-based rule). It is stronger on soft or jointed rock and weaker on hard rock (`rock_hard`).
  Overdeepening should then appear by itself where ice converges: below confluences, in troughs and in cirques.
- Debris: rock the ice erodes is carried and dropped at the margin, making moraines that dam lakes. Meltwater
  sediment spreads downstream as outwash, giving braided plains (reference 2).
- Numerics:
  - ice adjusts in centuries to a few thousand years, while erosion steps are 10–20 kyr, so sub-step the ice
    within each erosion step;
  - decide in the lab whether L1 runs its own ice or takes the sheet from L0;
  - native C (`native/lemcore.c`) is available if NumPy is too slow.

### P2: ice ages

- The climate history gets glacial cycles in its late part, roughly 100 kyr each, with cold glacials and warm
  interglacials. The polar ice sheet then advances towards the mid-latitudes and retreats, several times.
- The run ends in an interglacial that has today's climate, shortly after a deglaciation. The ground the ice left
  is fresh: basins not yet filled, moraines in place. This needs finer time steps near the end.
- This is configuration, not constants: number of cycles, amplitude, timing, and the final state. The studio will
  set it later.

### P3: lakes kept by physics

- Retire `fill_shallow` as a rule. A hollow should fill only with sediment the run actually deposits there: check
  that lakes trap their inflow's load and fill from their deltas.
- Keep the fixes for numerical artefacts only where the lab shows a hollow is one. `breach_new_pits`, which cuts
  outlets through pits made by the last coupling increment, is such a fix.
- Each lake record carries its origin from the run's own history: ice erosion at its nodes, debris at its outlet,
  a crater, a closed basin.

### P4: starting features (configurable)

- Impact craters (bowl, raised rim, central peak by size, age) and volcanic calderas (cone, collapsed summit), added
  to the starting state. Lakes form in them only if the run leaves them.
- Use the same configuration schema as P2, so the studio can drive it later.

### P5: rivers from the simulation, and ground that honours them

- The oracle's network and discharge are the rivers. The export does not solve them again.
- A river's character follows from oracle fields: slope, discharge, sediment load, hardness, ice and alluvium.
  - steep bedrock and boulder streams with cascades and step-pools (reference 1);
  - braided torrents and outwash below ice and on debris (reference 2);
  - meandering rivers on floodplains, with point bars and oxbows (reference 3). Meander migration and cut-offs
    likely need a finer level along river corridors (L3/L4 exist);
  - canyon rivers filling the floor of incised valleys (reference 4), with width from discharge
    (`river_width.npy`). The valley floor is at least as wide as the river.
- The cure for "pasted on": near a river, the game draws the ground from the river's own corridor (channel,
  banks, floodplain, valley floor) built from the oracle's river and valley. The river and its valley are one
  landform. Decide in the lab whether to do this with an export-time finer level along corridors or a game-side
  corridor shape driven by the oracle's channel attributes.

### P6: game integration

- The export takes the oracle's lakes (bed, level, and an outline from the oracle's bed shape) and its rivers.
  `flowWater.mjs`'s re-solve is retired.
- Mires and wetness come from the oracle's flats and water.
- Judge by eye in the game against the references and the
  [water look criteria](WATER_REDESIGN_2026-12-14.md): lake shapes, no sine-wave shore, no mire-river border, river
  variety, mountain and white-water rivers, highland lakes that drain to the lowlands.
- The zipper comes last.

### Runs

- Lab first. Then full L0 and L1 as a new run (t21 or later), next to t18.
- Today: L0 is about 8 min and L1 about 95 min, on the CPU. Up to double that is fine.

## State of the working tree (uncommitted, not to be committed as is)

The t20 work (relief noise, peat, the slope band, the climate lapse in the export, channel heads) is on hold:

- `groundRelief.js` and its test, `noiseLibraryJs.js` and its test, `oracleWetness.js`, `peatWetness.mjs`;
- changes in `planetCutPreview.wgsl.js`, `advancedTerrainCompute.wgsl.js`, `webgpuTerrainGeneratorPipelines.js`,
  `oracleDetail.wgsl.js`, `levelGrid.mjs`, `flowWater.mjs`, `flowRivers.mjs`, `oracleWater.js`, `gameEngine.js`,
  `README.md`, `poses.json`.

These changes are inert for exports without `relief` metadata, so t18f draws as before. Two exceptions:

- The binding change in `regionalTerrain.js` (`heightsReadWetness`, active only when an export sets
  `relief.peat`) is untested. The passes that keep only bindings 0–2 may break with it. Remove it unless P6 needs
  it.
- Exports t20a, t20b and t20c (the last one incomplete) are on disk. Leave them.

`PLANET_TOP_SOLVE.md` has a change that is not mine.
