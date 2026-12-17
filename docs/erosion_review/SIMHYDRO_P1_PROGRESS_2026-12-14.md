# Simulation hydrology P1 (ice): progress note, 2026-12-14

Status: work in progress. Nothing is committed. t18, t18f and the fallback tag are untouched. All runs are under new
names in `DATA/lab/`.

## What exists now

**The ice model** (`oracle/ice.py`, with C routines in `native/lemcore.c`):

- **Thickness as a state.** Each 20 kyr erosion step is split into sub-steps.
- **Plastic surface.** The ice surface over the extent follows Nye's plastic profile, computed by a Dijkstra front. The yield stress depends on the bed: cold rock, warm rock or soft sediment.
- **Balance flux.** Accumulation is routed down the ice surface and ablation is removed along the way. Extent, surface, flux and basal state are iterated together. A margin that flips between two states settles on the union of both.
- **Mass balance.** Positive degree-days with a seasonal range that grows with latitude and distance from the sea, daily scatter, a snow/rain split, and refreezing in the firn.
- **Basal temperature.** Robin's steady column, with geothermal heat, the heat the moving ice dissipates at its bed (shear stress × speed), and firn warming from refreezing meltwater. The bed is warm-based at the pressure-melting point.
- **Erosion.** Sliding speed × rock erodibility; soft sediment erodes 5× faster. Two depth limits:
  - supercooling: overdeepened basins stop deepening where the adverse bed slope exceeds about 1.5× the ice-surface slope;
  - flotation: below sea level the ice only erodes while grounded, which bounds fjord depth.
- **Debris.**
  - Eroded rock, wall collapse onto the ice, and river sediment reaching the ice all travel with it.
  - They melt out as till and moraines.
  - Moraines grow no higher than the ice beside them, and till stops where sediment is already 60 m thick. The rest goes to the meltwater as outwash.
- **Water.** Precipitation under ice is held as ice; meltwater leaves at the tongue.
- **Rock walls under ice.** Ice may support walls up to 1.25× the open ground's critical slope. Steeper walls collapse onto the ice.

**Coupling.**
- `lem.evolve` runs the model when `--ice` is given. Child windows run their own ice, with the parent's ice on their rim.
- Without `--ice`, a run is bit-identical to the committed t18 code, checked on three test tiles.

**A floating crust** (new, optional, `--isostasy`, in `lem.Forcing.isostasy`):
- The tectonic rate counts as crustal thickening. The surface rises by its buoyant part at once (18 %) and by the rebound under what erosion removes (82 %), spread over a 25 km flexural scale.
- Ice presses its bed down by ρ_ice/ρ_mantle of its thickness and the bed rebounds when the ice goes. P2 and P3 need this for lakes at former ice margins, such as the Baltic and the Great Lakes.

**Tests.**
- 66 pass: Halfar dome, Nye profile, mass closure of ice and debris, the supercooling limit, the flotation limit, a radius-agnostic check, degree-days, and isostasy.

**Lab.**
- New measures: glacier statistics and a valley cross-section shape index (b ≈ 1 is a V, b ≈ 2 is a U).
- The window sheets have new panels for ice thickness, till and moraines, and valley shape. There is a globe sheet for glacial erosion and till.
- `lab_compare.py` sets two scenarios side by side and checks the L0 terrain guard bands from the P0 report.

## What the first full runs showed

| Run | Result |
|---|---|
| `p1-ice` (ice, kinematic uplift) | Fails all 9 terrain guard measures. Mean land 925 m (baseline 471), relief p90 2.9 km (baseline 1.1), spires up to 12 km. |
| `p1b-ice` (+ walls fail under ice, till limit) | Stopped at 4 Myr: mean land 796 m vs baseline 681 m at the same time. Better, but still a runaway. |

The windows of `p1-ice` already show what P1 is for:
- kept lakes 0.67 % of land (baseline 0.008 %);
- the first lakes deeper than 20 m;
- braided rivers 16 % of length (baseline 7.5 %);
- 26 km of cascades (baseline 0).

**Cause.** Almost all of the excess height lies in the 24 % of land under ice for more than 8 Myr. That ground is a polar desert, median −18 °C at the game's ground, and it carries active mountain belts with a median of 1.6 km of tectonic uplift (p90 22 km).

Physically, ice there is thin, slow and frozen to its bed:
- on the baseline's ground under the pre-ice-age climate it covers 9 % of land;
- 17–22 % of it is warm-based;
- it erodes about 0.15 mm/yr, against 1–1.6 mm/yr of uplift.

The baseline kept these belts down with its drainage-routed glacier rule, which treats ice as half eroding even at −12 °C air; its own comments call it the buzzsaw that "keeps cold mountains from rising without end". So the oracle's kinematic uplift was tuned against an erosion that cold ice can't physically provide. On Earth, active belts in polar deserts are rare, and real rock uplift is mostly the isostatic response to erosion.

## Results with the floating crust (finished, 20 Myr)

Terrain guard on the L0 globe (±15 % or ±0.05 of baseline-t18c). Full tables are in `DATA/lab/*/compare_baseline-t18c.md`.

| Measure | p1c-ice-iso | iso-control (crust, no ice) | Baseline t18c |
|---|---|---|---|
| Mean land height | 478 m (ok) | 359 m (out) | 471 m |
| Relief p50 / p90 | 451 (out) / 1,271 (ok) | 296 (ok) / 829 (out) | 347 / 1,146 |
| Slope p50 / p90 | 0.080 (out) / 0.326 (out) | 0.052 (ok) / 0.205 (out) | 0.059 / 0.281 |
| Plains / rolling / hilly / mountainous | 0.03 / 0.10 / 0.31 / 0.56 | 0.16 / 0.15 / 0.31 / 0.38 | 0.13 / 0.15 / 0.26 / 0.45 |
| Guard measures outside | 6 of 9 | 4 of 9 | |

- **The crust alone** lowers and softens the land: mean height −24 %, relief p90 −28 %, and no L0 lakes kept.
- **Ice on that crust** keeps the mean height but roughens the land. Relief p50 is +30 % against baseline, plains fall from 13 % to 3 %, and mountainous land rises from 45 % to 56 %.

  The likely cause is the isostatic rebound of glacial valley erosion: the crust lifts the peaks as the valleys are emptied, a known effect (Molnar & England 1990). Add to that cold-ice protection of the uplands.

So neither run passes the guard. The runaway is gone, but the land's character changed.

The lakes and rivers in the p1c windows, against baseline:
- lakes kept: 10 against 4;
- lakes deeper than 20 m: 6 made and 4 kept, against none;
- glacial-scour and glacial lakes: 8 kept, against none;
- braided rivers: 2.9 % of length (baseline 7.5 %);
- cascades: 4.8 km (baseline 0).

Glaciated valleys are still rare: n = 41, shape b 0.42. The ice is too thin and too cold in the window latitudes to cut U-valleys.

## The game pipeline (tested before going further)

Following the owner's rule that each phase be judged in the game, the lab windows were spliced into a copy of the planet (`splice_windows.py`). It was exported with the oracle's own lakes and rivers, and poses were rendered in the cores of the windows (`game/slicePoses.mjs`).

The finding: the drawn ground cannot hold the oracle's valleys (256 m nodes, approximating B-spline). The exporter digs the rivers in by lowering spline nodes. On the spliced export:
- 13,752 nodes were lowered more than 20 m, and 4,266 more than 50 m, across the whole planet;
- the deepest drop was 226 m.

With the interpolating prefilter the fit diverges. The proposed fix is a valley sweep along the network: see `VALLEY_SWEEP_DESIGN_2026-12-14.md`. The water acceptance tests built from the owner's verdict are listed there too (`game/waterAcceptance.mjs`).

## Why isostasy alone cannot settle it

With a floating crust the surface follows dh/dt = 0.18 (uplift - erosion): the kinematic model's dynamics, about
5.5x slower, with the same end states. Scaling the thickening rates up by 5.5 to restore t18's timing restores the
kinematic model exactly, and with it the cold-ice runaway. So no choice of rates keeps t18's mountains and also
stops cold ice from protecting rising ground.

The geology literature describes this case as glacial protection. Thomson et al. (2010, Nature) found that
cold-based ice let the southern Patagonian Andes grow higher, while temperate ice to the north wore them down.
What limits the height is crustal strength: thickened crust spreads sideways (the plateaus of Tibet and the
Altiplano, near 4-5 km).

## Open decision (for the owner)

To keep t18's look with a physical crust, the tectonic thickening rates need re-tuning: a tectonics config change, not an ice change. Options:
1. Floating crust plus re-tuned belt rates. Physically right; changes the tectonic calibration.
2. Kinematic uplift, plus a ceiling for crustal strength (plateaus stop near 4–5 km). Cold polar belts then end as high, ice-capped plateaus: realistic on its own terms, but polar regions get much higher than in t18.
3. Partial compensation, between the two.

My recommendation is 1. The numbers from the current runs will decide it.
