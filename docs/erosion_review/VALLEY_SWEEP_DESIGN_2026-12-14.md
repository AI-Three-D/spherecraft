# Valley sweep: drawing the oracle's valleys so its own rivers fit (design, 2026-12-14)

Status: first version implemented (owner's go-ahead 2026-12-14): `game/valleySweep.mjs`, `VALLEY=1` in exportAtlas.mjs. Results at the end. It is a reconstruction of the oracle's valleys at the game's node spacing (smoothed axis, chosen floor widths and wall shape), not an exact copy of the simulated ground: judge it by the drawn ground against the oracle's (humps, trenches) and by the renders.

## The problem, measured

The game draws the planet as a cubic B-spline. Its nodes are 256 m apart: the means of the oracle cells around each cell corner. A valley one or two cells wide (256-512 m) loses most of its depth in this:

- a one-cell channel's height is averaged with three neighbours at each corner;
- the approximating spline smooths the result again.

The drawn valley floor therefore sits 20-200 m above the oracle's channel.

When the export uses the oracle's own rivers, it must get the water down to the drawn ground. It does this by lowering spline nodes under the river (`fitRiverNodes`, `lowerUnderRivers`). Each lowered node pulls down a 1 km-wide patch, so the result is trenches. On the spliced test export (slice-test-nopf):

- 6,002 nodes were lowered more than 20 m, and 2,043 more than 50 m;
- the deepest drop was 220 m.

The interpolating prefilter (`ORACLE_PREFILTER=1`) makes this worse: 10,817 nodes were lowered more than 50 m, by up to 257 m. Its coefficient-space floors and value-space floors conflict, and the fitting diverges.

The production fallback (t18f) avoids trenches the other way round. It drops the oracle's water and solves new water in the drawn surface's hollows (flowWater.mjs). That is why its lakes are smooth blobs:

- the acceptance checker gives t18f lakes a divider dimension of 1.02 (median of the 150 largest lakes);
- natural shorelines measure about 1.1-1.3 at these scales.

Only 23 of its 4,096 lakes lie on oracle lakes.

Neither way works. The cause is the same in both: the drawn ground cannot hold the valleys the water runs in.

## The idea

Valleys are the one feature that the 256 m spline loses and the water depends on. Their geometry is also known exactly where it matters: along the river network. So draw them **along the network** at the resolution they need, instead of the grid's:

- **ground = smooth-min(spline, valley(s, n))**, where s is the distance along a river and n the distance across it.
- The valley profile comes from the oracle:
  - its floor is the oracle channel's height along the river (monotone, as the oracle routes it);
  - its walls are the oracle ground sampled across the river (cells at 256, 512 and 768 m on each side);
  - its floor width and wall shape come from the simulation's own state: alluvium (floodplain), glacial erosion (U-shaped), rock hardness (box canyon versus V).

This is not carving-to-fit. Nothing is lowered to make water fit a surface it was not made for. The water and the valley come from the same cells of the same simulation. The sweep is a *representation*: the drawn ground becomes *more* faithful to the oracle, since the spline's loss along the network is put back.

It is the approach of Génevaux et al. (2013, *Terrain generation using procedural models based on hydrology*, SIGGRAPH): river network first, then valley profiles swept along it and blended into the surrounding terrain. Here the network and the profiles come from a simulation rather than from rules.

## Where it lives

The game's river field (core/world/water/riverField.js) already sweeps a channel and its banks along every river. It uses 2 m texels and cuts at most 160 m beyond the water's edge. A valley is 0.3-2 km wide, too wide for 2 m texels planet-wide. So there are two layers:

| Layer | Resolution | Holds |
|---|---|---|
| Atlas nodes | 128 m (`ORACLE_NODES=2`, already supported by the export and the game for ground-only) | the valley sweep: floor, walls, U/V/box shape, rasterised into the nodes in the export |
| River field | 2 m | channel, banks, gorge walls narrower than a node, whitewater, as now |

Export changes (exportAtlas.mjs):

1. **Nodes at 128 m**, interpolated from the cells. The planet atlas grows from 25 MB to about 100 MB raw. A two-level layout is possible later: 128 m only in tiles that hold rivers.
2. **Valley sweep into the nodes.** For each river polyline (already traced as now):
   - the floor z_f(s): the oracle cells' heights along the path, monotone, matching the river's level minus its depth;
   - the half-widths w_f(s): the floor, from alluvium thickness and discharge (hydraulic geometry plus floodplain);
   - the wall profile: per side from the cells across the river, with a shape exponent b from the cell's history. A cell eroded under ice gets b near 2 (U); hard rock under incision gets a box (steep wall, sharp shoulder); otherwise V (b near 1).

   Each node takes `min(node, z_f + wall(|n| - w_f))` within the wall's reach, blended by a smooth-min of width about one node. This replaces `lowerUnderRivers` and `fitRiverNodes`, so no node moves for a river except through the oracle's own valley.
3. **Interpolating prefilter** after the sweep (splinePrefilter.mjs), so the drawn surface passes through the swept nodes. The conflict that diverged before (floors in coefficient space against value space) goes away, because there is no iterative river fit any more: one prefilter pass.
4. **Lakes**:
   - masks and levels as now, from the oracle (lowerUnderWater stays for lake beds, which are at least one cell);
   - the lake's shoreline detail comes from the 128 m nodes plus the ground relief;
   - outlets: the sweep runs from the lake's outlet cell, so the outlet stream gets a valley down the oracle's own outlet path (whitewater where it is steep).
5. **Checks**: `checkWater.mjs`, plus the acceptance checker `waterAcceptance.mjs` (below).

Game changes: none for the layer itself. The game already draws `ORACLE_NODES=2` exports (span 2049). The river field reads the drawn ground as before, so its banks sit on the swept valley floor instead of a hillside. Narrow gorges (floor under a node wide) are the river field's job: a "gorge" bank type with walls up to the oracle wall height. That is a later step and judged in the game.

## Faithfulness check

After the sweep, sample the drawn ground (`openAtlas.drawn`, the shader's interpolation) along every river and across it at 0, 128, 256 and 512 m, and compare with the oracle cells:

- the floor error along rivers: median |drawn - z_f| under 2 m, p99 under 10 m;
- no river point more than 1 m under its own banks' drawn ground beyond the channel (no trench);
- the whole-planet terrain statistics (relief, slope percentiles, land classes) within ±2 % of the oracle cells' own; the sweep only acts near rivers.

## Acceptance tests (owner's verdict of 2026-12-14, as numbers)

`tools/erosion-oracle/game/waterAcceptance.mjs EXPORT [SPLICED_LEVEL]` measures the water the game draws. Each item is also judged on screenshots at the owner's poses and at poses of each window (slicePoses.mjs).

t18f (production fallback; 150 largest lakes; 14,051 km of river):

| Criterion | Measure | t18f | Target (literature / photos) |
|---|---|---|---|
| Lake shapes: blobs, straight sides, sharp corners | divider dimension of the drawn outline, 25-400 m | 1.019 (p25-p75 1.014-1.027) | 1.1-1.3 |
| | shore development P/2√(πA) | 2.16 | glacial lake districts 2-4 |
| | straight runs (≥ 600 m turning < 6°) share of shore | 12 % | < 5 % |
| | sharp corners per 10 km of shore | 1.0 | screenshot |
| Shore "sine wave" up close | power share at the node period 256 m ±20 % of 150-600 m | 0.11 | below t18f; screenshot |
| Highland lakes drain down | lakes 500-1000 m with an outlet / steep outlet (≥ 40 m in 2 km) | 61 / 46 of 622 | most with outlets in humid climate |
| | lakes ≥ 1000 m with an outlet / steep | 5 / 4 of 82 | as above |
| Mire rivers with dry strips | share of wet-ground banks standing as a dry strip (export ground) | 0.1 % | the strips are not in the exported ground: they come from the game's banks and floor cover, so screenshots |
| River monotony | width variation (CV over 500 m bins, width/√Q), reaches ≥ 5 km | 0.05 | 0.2-0.4 |
| | wide spots (width 1.5x its 3 km median, or a lake) per 10 km | 0 | > 1 |
| | sinuosity over 1 km bins (export polyline) | 1.03 | 1.1-1.5 in lowlands (the game adds a wobble on top) |
| No mountain rivers | river length ≥ 500 m / ≥ 1000 m altitude | 5.8 % / 1.4 % | follows the land's hypsometry |
| | river length at gradient ≥ 3 % / ≥ 8 % | 16 % / 6.4 % | |

The targets are first values: the owner's screenshots decide.

## First results (t18v, 2026-12-14)

The export ran l1-t18 unchanged (`VALLEY=1 ORACLE_NODES=2 ORACLE_PREFILTER=1`, so 100 m nodes on this planet, where L1 cells are 201 m) and was written to `DATA/game/t18v`.

- **The sweep:** 89,540 river cells. 663k nodes were lowered, by 5.2 m on average and 225 m at most.
- **Rivers fitted:** no node was lowered for a river.

The drawn ground above the river water, for rivers of at least 1 m³/s on dry stretches (scratch `humps.mjs`):

| Export | p50 | p90 | p99 | > 2 m | > 5 m | > 30 m | Nodes dug for rivers |
|---|---|---|---|---|---|---|---|
| t18v (sweep) | 0.28 | 0.76 | 4.9 | 3.4 % | 1.0 % | 0 | none |
| slice-test-nopf (old fit) | 0.25 | 0.45 | 1.6 | 0.7 % | 0.25 % | 0.03 % | 6,002 over 20 m, deepest 220 m |
| v8 (older) | 0.08 | 8.4 | 43 | 19.6 % | 13.8 % | 2.1 % | |

The acceptance checker, t18v against t18f:

| Measure | t18f | t18v |
|---|---|---|
| Lakes measured | 150 largest | 51 (all the oracle has) |
| Lake divider dimension | 1.02 | 1.10 |
| Straight shore runs | 12 % | 0 |
| Sharp corners per 10 km of shore | 1.0 | 19 |
| River width variation | 0.05 | 0.015 |
| Wide spots per 10 km | 0 | 0 |
| River length ≥ 500 m altitude | 5.8 % | 5.0 % |

In the game (`simhydro_2026_12_14/pipeline/t18v-places-*.jpg`):
- **Rivers** lie in their valleys: no trenches and no floating water.
- **Shallow oracle lakes** (most of t18's are under 3 m deep):
  - they come out speckled, because the ground relief pokes through the water;
  - where the drawn ground stays under the lake's level beyond its cells, the mask's staircase shows (w1).
  - Lakes need the same treatment as valleys: draw the oracle's basin (a bed under the relief, a rim over the level).
- **Rivers** are still uniform, with straight, parallel banks.

## Lakes and mires on the oracle's water, t18v5–t18v11 (2026-12-15)

All exports use `VALLEY=1 ORACLE_NODES=2 ORACLE_PREFILTER=1` from l1-t18 under new names. t18/t18f are untouched. Pictures are in `simhydro_2026_12_14/pipeline/` (t18v6-*, t18v7-w1-speckle, t18v11-*).

**What changed:**

- **Lake level:** set by what the drawn basin holds (`lakeBasin.mjs basinWater`). It is the highest level, at most the oracle's, at which the water doesn't reach the frame, another lake or the sea. The flood runs 4× finer than the mask: at mask resolution it stepped over 100 m sills.
  - 40 of 53 lakes keep the oracle level, 12 drop 0.1–2.6 m (outlet sills drawn a little lower), and lake 24, perched 58 m above its neighbour, drops 41 m.
- **Mask:** the water plus a 3 m shore band, widened by one texel except across a sill.
  - Edge cut by the mask (ground under the level just outside it): t18v4 5.3 %, t18v11 2.6 %.
  - What remains is mostly outlet corridors, where the river field carries the water on.
- **Wetness:** the VALLEY path never ran flowWater, so t18v–v4 had no wetness file and the game spread mire evenly. `game/groundWetness.mjs` now computes it with the same rule on the drawn ground, using the export's lakes. Land wet share: 13.9 % (t18f 14.7 %). Mires now line the rivers.
- **Lake shores:** the oracle's lakes are flat fills, most only centimetres deep. Only the cell set (200 m) says where a lake is.

  | Version | Rule | Result |
  |---|---|---|
  | v6 | each node set to a bed or a rim | sawtooth shores along the node lattice |
  | v7 | deepen only what lies under the level | speckle everywhere (no depth to work with) |
  | v8–v10 | blurred cell set of each lake | rounded, but straight cell rows stay straight |
  | v11 | land relief (land cells' height over the level, lake cells 3.5 m under it, blurred) | slightly less boxy; shores frayed by the micro relief |

**Numbers, p50 over lakes:**

| Measure | t18f | t18v | t18v6 | t18v11 |
|---|---|---|---|---|
| Divider dimension | 1.019 | 1.097 | 1.071 | 1.061 |
| Corners per 10 km | 1.0 | 18.9 | 12.5 | 12.2 |
| Node ripple | 0.109 | 0.144 | 0.169 | 0.124 |

t18f's low numbers come from the blob shores the owner rejected, so they are not the target.

**Conclusion:** a lake shore cannot be read from 200 m flat fills. Below the cell size, the shape has to come from a finer simulation (the oracle's L2 windows, 12.6 m) or from a shore model. Neither has been done yet. The same holds for river form (Codex review 2026-12-14): the oracle gives the network, discharge and valleys, and a finer corridor stage has to give the channel.
