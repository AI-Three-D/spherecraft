# Hierarchy below the oracle: comparison and work log (2026-12-19)

The owner's goal: terrain whose coarse levels come from the erosion oracle and whose finer levels come from a runtime
model, with water consistent. Work incrementally, verify each step at many sites around the world, then keep
optimizing (owner 2026-12-19).

## Where it stood

- Oracle L0 (1 km) and L1 (256 m) cover the planet (`l1-t18k`, tectonic). L2 (64 m), L3 (16 m), L4 (4 m) ran only at
  five sites (7 Dec, from an older classic L1). Training pairs exist for L1 tiles only.
- The game draws L1 (B-spline, prefiltered) plus, below it, the runtime chain: meso detail (RuneVision's stacked
  gullies at the octaves the oracle lacks, driven by the oracle's rock and topographic position:
  `core/world/terrain-generator/oracleDetail.wgsl.js`), ground relief on gentle ground (`groundRelief.js`), per-tile
  micro detail. Water is solved offline on that drawn ground (fine windows).
- Neural lab (5 Dec): compression of known terrain (64 m anchors: 0.23 m error, 0.03 ms) and a 938-parameter MLP
  student against an erosion teacher that was never accepted. No model of oracle L1 to L2/L3 exists.

## Method

1. Ground truth: oracle L2 (and L3) windows run from the game's own L1 (`l1-t18k`) at sites spread over the world.
2. The game's drawn ground baked at the same face-grid cells (`bakeGround.mjs WINDOW=face,N,i0,j0,cells`).
3. Statistics of both (`tools/erosion-oracle/hierarchy/terrain_stats.py`): slope quantiles, flat/steep shares,
   spectrum bands, Laplacian, channel density, closed depressions; plus renders.
4. Candidates for the runtime chain, each measured the same way at all sites.

## Log

### Step 1: truth windows and the baseline (12 sites, L2 64 m)

- Sites: 12 land points of a 400-point Fibonacci lattice, chosen across the range of L1 relief (2 km local std from
  0 to 929 m; g00 flat .. g11 high mountains). Oracle L2 run from `l1-t18k` at each (`run_site.py --l1`, tectonic,
  2 Myr, about 2.5 min a window). L3 (16 m) at g03 and six more (14 min each).
- Pixel comparisons do not apply: tectonic windows evolve on their own (mean elevation drifts 30-80 m from the
  parent), so only statistics are compared.
- **As drawn** (L1 spline + meso gullies + ground relief), medians over the 12 sites, against the oracle's L2:
  slopes within 8 %, flat share x1.05, channel density x1.10, spectrum within 0.03 log10 from 400 m up, but
  **+0.27 log10 at 100-200 m and +0.17 at 200-400 m**: 1.5-3x too much power on the mountain sites (g04, g06-g11),
  about right on gentle ones.
- Closed depressions: the game's come mostly from the ground relief (none without it at most sites); the oracle's
  L2 surface holds none by construction (it is stored drained), so this is not a fair test.
- Without the meso gullies the drawn ground lacks 1-2 orders of power at 100-200 m: the gullies are needed, at less
  strength on steep ground. Per-site best strength (power decomposition, base vs no-meso vs truth): 0.6-1.0 on steep
  sites (median slope over 0.25), 1.0-1.4 on gentle ones, in the 100-200 m band.
- L3 at g03 (16 m): Laplacian equal (0.0192 vs 0.0187), 100-200 m equal, 50-100 m 1.7x, channels 1.3x.

### Step 2: candidate A, gully strength eased on steep ground

`oracleDetail.wgsl.js` DETAIL.steepEase: strength x (1 .. F) from slope 0.15 to 0.6; `?mesoSteep=F` for tests.

Medians over the sites (bands: log10 difference to the oracle; others: ratio game / oracle):

| L2 (12 sites) | F 1 (as drawn) | F 0.7 | F 0.5 |
| --- | ---: | ---: | ---: |
| 100-200 m | +0.268 | -0.024 | -0.299 |
| 100-200 m, steep sites | +0.321 | +0.054 | -0.241 |
| 200-400 m | +0.170 | +0.031 | -0.037 |
| Laplacian | 1.118 | 0.869 | 0.728 |
| slope p50 / channels | 1.08 / 1.10 | 1.07 / 1.10 | 1.06 / 1.07 |

| L3 (7 sites, 16 m) | F 1 | F 0.7 |
| --- | ---: | ---: |
| 25-50 m | -0.045 | -0.286 |
| 50-100 m | +0.449 | +0.204 |
| 100-200 m | +0.496 | +0.221 |
| 200-400 m | +0.318 | +0.159 |
| flat share | 1.98 | 1.91 |
| channels | 1.24 | 1.23 |

- L2 is matched at F 0.7; L3 (0.9 Myr more erosion on 16 m cells) wants less (its ground smoother at 50-400 m than
  L2's): F 0.6 tried as the compromise. The bake leaves out the per-tile micro detail, which the game adds at the
  finest scales (25-50 m).
- The game keeps about twice L3's flat share at 16 m: L3 narrows the valley floors L1 leaves wide.
- In the game (mountain sites g05, g07, g08 from 350 m up): the change is subtle; slopes keep their form, gullies
  incise less, a few rock outcrops soften (rock follows slope). Pairs in `hierarchy-2026-12-19/`.

| (F 0.6 added) | L2 F 1 | L2 F 0.7 | L2 F 0.6 | L3 F 1 | L3 F 0.7 | L3 F 0.6 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 50-100 m | | | | +0.449 | +0.204 | +0.099 |
| 100-200 m | +0.268 | -0.024 | -0.149 | +0.496 | +0.221 | +0.096 |
| 200-400 m | +0.170 | +0.031 | -0.005 | +0.318 | +0.159 | +0.107 |
| Laplacian | 1.12 | 0.87 | 0.79 | 0.88 | 0.64 | 0.56 |

**Chosen: F 0.6** (sum of |error| over the 50-400 m bands of both levels 0.46, against 0.64 at 0.7 and 1.47 as
drawn before). Default in `oracleDetail.wgsl.js`. The Laplacian falls because the finest scales (25-50 m) are left to
the per-tile micro detail, which the bake does not hold.

Water check: the 12 random river views of t18kcu9s at F 0.6 look as before (no water over banks, no dry or bared
beds): the gullies are on slopes only and stop short of water ([survey](hierarchy-2026-12-19/river-survey-meso06.png)).

### State and next steps

- Calibrated: the runtime gullies against the oracle's L2 and L3 at 12 + 7 sites (one parameter, slope-dependent).
- ~~Not yet matched: the game keeps about twice the oracle L3's flat share at 16 m.~~ Corrected in step 8: a ratio
  of tiny shares (0.002 against 0.009); in absolute terms the flats match within 0.03.
- A learned L1 -> L2/L3 model (the "hierarchical student") would have these truth windows as its first test set;
  with one parameter already matching the band powers within about 0.15 log10, its gain would have to come from
  shape (valley floors, drainage-aligned detail), not amplitude.

### Step 3: candidate C, stronger gullies on gentle ground (rejected)

`DETAIL.gentleFactor` (`?mesoGentle=`), below slope 0.15. At 1.3: L2 100-200 m -0.149 -> -0.121, but L3 50-100 m
+0.099 -> +0.254; summed |error| over 50-400 m at both levels 0.46 -> 0.61. Kept at 1.

Per-site errors at F 0.6 (L2, 100-200 m / 200-400 m) spread about +-0.3 log10 and do not follow slope: gentle g00-g02
-0.29 .. -0.48 at 100-200 m (their flanks are locally over 0.15 and eased too), steep g04, g06, g09 +0.28 .. +0.35 at
200-400 m, g05 -0.40. The rest of the error is local (rock, the oracle's history), the case for a richer, learned
calibration once a test set this size exists for it.

### Step 4: candidate D, later ease (rejected)

`?mesoEase=0.25,0.7` (the ease toward 0.6 starts at slope 0.25 instead of 0.15, so gentle flanks keep more gullies):

| | L2 F 0.6 | L2 D | L3 F 0.6 | L3 D |
| --- | ---: | ---: | ---: | ---: |
| 25-50 m | | | -0.363 | -0.257 |
| 50-100 m | | | +0.099 | +0.231 |
| 100-200 m | -0.149 | -0.115 | +0.096 | +0.114 |
| 200-400 m | -0.005 | +0.025 | +0.107 | +0.111 |
| Laplacian | 0.79 | 0.82 | 0.56 | 0.64 |

Summed |error| 0.60 against 0.46. Every change that adds gullies to L2's gentle ground adds them at 50-100 m on L3
too: the remaining L2 deficit at 100-200 m and L3 excess at 50-100 m are a spectral tilt, not a slope dependence.
Next: the octave set (`?mesoOct=`), fewer, coarser octaves with more strength.

### Step 5: two octaves (rejected)

`?mesoOct=2&mesoSteep=0.8` (the 80 m octave left out, the other two stronger): L2 100-200 m -0.149 -> -0.072,
200-400 m +0.038; L3 50-100 m +0.070, 100-200 m +0.193, 200-400 m +0.179, 25-50 m -0.67. Summed |error| 0.55 against
0.46. The 80 m octave carries little of the 50-100 m band (the filter's gullies are broadband): leaving it out moves
power to coarser bands, not finer.

The amplitude has converged: one factor cannot lift L2 at 100-200 m without lifting L3 at 50-100 m. L2's 100-200 m
band is 2-4 cells of 50 m, next to its Nyquist; L3 resolves the same wavelengths with 6-12 cells and is the better
judge there. F 0.6 stays.

### Step 6: shape metrics

Two shape metrics added to `terrain_stats.py`:

- `lap_skew`, the Laplacian's skewness: > 0 sharp valleys and rounded crests, < 0 the reverse.
- `across_share`: of the detail's gradient power (under 400 m) on sloping ground, the share across the slope (0.5
  isotropic; gullies and spurs running down the slope push it up).

Medians (game - truth):

| | L2 no meso | L2 F 1 | L2 F 0.6 | L3 F 1 | L3 F 0.6 |
| --- | ---: | ---: | ---: | ---: | ---: |
| lap_skew | -1.09 | -1.75 | -1.71 | -0.02 | -0.16 |
| across_share | -0.085 | -0.009 | -0.041 | +0.043 | +0.002 |

- The gullies run the right way: across_share within 0.04 at both levels (without them L2 is 0.085 short).
- At L2 the oracle's valleys are sharp (truth skew about +1.7 at 64 m; its parent drawn smooth +0.3; the game
  without meso +0.34, the same as the parent: the B-spline drawing of L1 is not what loses it). The sharpness is
  the oracle's own channels below L1, most on gentle ground (g00-g04 truth +2.4 .. +3.0, game about 0): narrow
  incised streams in wide flats. The game's gullies are symmetric and add sharp crests (skew falls with them).
- At L3 (16 m) the truth's skew is lower (+0.3 .. +0.6 on steep sites; the extra time widened the channels) and the
  game matches it on steep ground; gentle sites (g01, g03: truth +2.6, +1.7, game +0.1, 0.0) keep the gap.

### Step 7: ridge and crease rounding (rejected)

`?mesoRidge=0.8,0.5&mesoCrease=0.1,0.05` (rounder crests, sharper creases than the filter's 0.4,0.2 / 0.3,0.1):
L3 lap_skew -0.16 -> +0.97 (past the truth: too sharp at 16 m), L2 -1.71 -> -1.66 (unchanged at 64 m), bands within
0.03. The rounding acts at the finest octave only. Kept as is.

### Step 8: what the remaining differences are

- **Slopes are L1's.** The game's slope quantiles without gullies equal L1 upsampled at every site (p10, p50, p90
  within 0.01); the gullies change p90 by 1-2 %. The slope differences to L2 and L3 (p90 0.93 at L2; p10 0.74 at
  steep L3 sites, g11 0.68 against 0.91) are the oracle's levels drifting from L1 (tectonic mode), not the runtime.
- **Flats match.** L3 flat shares in absolute terms: g03 0.040 / 0.015 (game / truth), g04 0.057 / 0.078, others
  within 0.01; g01 0.41 / 0.61 (L3's plains are exactly flat, the game's relief gives them 3 m of roughness). The
  "1.9x" of step 2 was a median of ratios of tiny shares.
- **L1 is grid-aligned in places, and the game inherits it.** New metric `axis_share` (gradient power at 150 m-1.5 km
  within 15 degrees of the grid axes; 1/3 isotropic): L2 truth median 0.335, L1 upsampled 0.355, the game 0.352 (the
  gullies take off a little). Worst g00 0.399 (truth 0.340), g08 0.388 (0.363), g03 0.393 (0.373). At g03 the
  game draws north-south and east-west valleys and straight-edged blocks about 1 km across
  ([L1, game, L2](hierarchy-2026-12-19/g03-L2-grid-aligned-L1.png),
  [L3 window by layer](hierarchy-2026-12-19/g03-L3-layers.png)): in L1 itself (the export before the fine
  windows, t18kcgnd, is identical there: 0.0 m), not in the spline, the relief or the gullies. L2 redraws these as
  dendritic valleys. A runtime layer cannot undo it without moving the water; the fix belongs to L1 (routing) or to
  a stored L2.
- **The oracle's finer levels have artefacts of their own.** Long straight diagonal lines across flats in L2 (g00,
  g02) and L3 (g01) ([L2](hierarchy-2026-12-19/gentle-L2-diagonal-lines.png),
  [L3 high-pass](hierarchy-2026-12-19/gentle-L3-highpass.png)): thin straight channels (flat routing), which make
  most of the truth's high Laplacian skew on gentle ground (+2.4 .. +3.0). That gap is not one to close.

### Step 9: the noise floor

The oracle's L3 against its own L2 over the same ground (L3 point-sampled at L2's cells, 7 sites):

| | 100-200 m | 200-400 m | 400-800 m |
| --- | ---: | ---: | ---: |
| median (L3 - L2) | -0.185 | -0.019 | +0.009 |
| median per-site \|L3 - L2\| | 0.246 | 0.070 | 0.039 |
| range | -0.70 .. +0.33 | -0.43 .. +0.23 | -0.41 .. +0.14 |

The game's errors at F 0.6 (L2 -0.149 at 100-200 m, L3 +0.096; per-site spread about +-0.3) are inside the levels'
own disagreement. No calibration from these windows, learned or not, can be told apart from that noise: the
runtime model has converged to what statistics can measure. Better per-site fidelity would need the oracle's L2 as
data (stored, as L1 is), not a better runtime model.

Rough cost of a stored L2: about 86 000 km^2 of land (if 40 % of the planet is land) at 2.5 min per 19 x 19 km window is about 230 windows, 10 CPU
hours; 6 x 4096^2 cells at 2 bytes, 200 MB. In tectonic mode L2 drifts 30-80 m from L1 (rms about 55 m here), so the
water would have to be solved on it, and L2 needs its own fixes first (the diagonal lines above).

### Step 10: L1's cell shows through (periodic imprint)

[`grid_phase.py`](../../tools/erosion-oracle/hierarchy/grid_phase.py): mean |second difference| grouped by the cell's
phase within L1's 201 m cell (the largest group over the mean; 1.0 none). At the 12 L2 sites, medians:

| oracle L2 | L1 upsampled | game, no gullies | game, F 0.6 |
| ---: | ---: | ---: | ---: |
| 1.03 | 1.30 | 1.32 | 1.13 |

At g03 L3: spline alone 1.67, with relief 1.52, with gullies 1.19 (L3 truth 1.09). The curvature of the drawn ground
bunches at one phase of every L1 cell: L1's valleys are kinks at its nodes (cell-wide channels), and any surface
that passes through the nodes keeps them, so the game's spline (keys + prefilter, chosen so the rivers keep their
valleys) shows L1's 201 m grid as a faint periodic texture, and on gentle ground (where the gullies are light) as
the straight-edged blocks of step 8. Not from the atlas's 128 m nodes (period 8 at L3: 1.02-1.05) and not from
L0's 1 km cells (period 16 at L2 adds little to period 4, at a phase that differs by site).

The gullies take away about half of the excess. A runtime fix (an approximating spline, a jitter of the sampling)
would move the valleys off the rivers. The clean fix is offline: the export's finer nodes from a finer oracle level
(an L1.5 at 128 m or the L2, coupled to L1) instead of interpolated, the same conclusion as step 9.

### Step 11: correction to step 8 (L1 orientation)

The axis-share excess at the sites (+0.02) is not an L1 defect worth chasing:

- Planet-wide on land (band 1-6 L1 cells): l1-t18 0.341, l1-t18k 0.338 (corner cut), l1-t18e 0.373 (4-neighbour
  routing, rejected earlier): the L1 in use is as isotropic as the run without corner cut.
- At the 12 sites in L1's own cells: l1-t18 median 0.320, l1-t18k 0.326; site by site both up and down.
- Separable cubic (or linear) upsampling adds none: L2 truth taken to L1's cells and back, 0.336 -> 0.337 (0.338).
- g03's north-south valleys are in both L1 runs ([l1-t18, l1-t18k](hierarchy-2026-12-19/g03-l1-runs.png)): cell-wide
  channels on a 201 m grid. What the eye reads as blocks there is step 10's periodic kink, not orientation.

### Step 12: in-game survey, all 12 sites

[Sheet](hierarchy-2026-12-19/survey-12-sites-F1-vs-F06.png), each site left as drawn before (F 1), right F 0.6
(t18kcu9s, one still frame each, the same pose). The landforms do not change; gullies are shallower on steep ground
and some small rock patches on gentle flanks go with them (rock follows the gullies' slope: g06 foreground, g07).
No seams, steps or new artefacts. Five sites are snow-covered (g00-g02, g10, g11) and show little either way.

## Where it stands (end of the 2026-12-19 run)

**Done, uncommitted:**
- `oracleDetail.wgsl.js`: the meso gullies eased to 0.6 of their strength on steep ground (slope 0.15 -> 0.6),
  the one change that survived; URL overrides for comparisons (`mesoSteep`, `mesoGentle`, `mesoEase`, `mesoOct`,
  `mesoRidge`, `mesoCrease`), defaults unchanged otherwise.
- `bakeGround.mjs`: `WINDOW=` (exact face-grid windows), `QUERY_EXTRA=`, exits when done.
- `tools/erosion-oracle/hierarchy/`: `terrain_stats.py` (bands, slopes, channels, `lap_skew`, `across_share`,
  `axis_share`), `compare_site.py`, `aggregate.py`, `tags.py`, `grid_phase.py`.

**What the numbers say:**
- Runtime detail (L1 spline + gullies + relief) against the oracle's own finer levels at 12 + 7 sites: band powers
  within -0.15 / +0.10 log10, slopes as L1's, flats within 0.03, channel density x1.08 (L2), gullies running down
  the slope as the oracle's do (across_share within 0.04).
- That is inside the oracle's own L2-vs-L3 disagreement (median 0.25 log10 per site at 100-200 m): the runtime
  model has converged to what can be measured against these levels. Four other variants measured worse.
- Left in the drawn ground: L1's 201 m cell shows as a faint periodic curvature (1.13 against 1.03 in L2, after
  the gullies), from L1's cell-wide channels kinked at its nodes.

**Recommendation (owner decisions):**
1. Keep F 0.6 (commit when convenient).
2. A learned (neural) L1 -> L2 model is not worth it for amplitude: there is nothing left to fit above the noise
   floor. Its only gain would be shape (valleys following drainage below 200 m, no 201 m kink), which a stored
   oracle level gives directly.
3. If finer fidelity is wanted next, it is the stored level: the export already splices L2/L3 site windows into the
   atlas (`exportAtlas.mjs` SITES_DIR, blended over the halo). Planet-wide L2 is about 230 windows (CPU, about 2.5 h
   at four at a time) and 200 MB; it needs the water solved on it (L2 drifts about 55 m rms from L1) and the L2
   straight-line flats artefact fixed first. Not started: it changes all water.

### Step 13: water check before the commit

The drawn ground baked at F 1 and at F 0.6 (6.3 m cells, 6.4 km windows ahead of ten poses of
`tools/erosion-oracle/game/poses.json` with water: p34-river, p34b-plain-river, p35-pools, p36-slope, p37-gullies,
w1-lake-shape, w2-alpine-lake, w3-river-lake, w5-mire-river, young_belt), compared with
[`water_delta.mjs`](../../tools/erosion-oracle/hierarchy/water_delta.mjs) and
[`lake_mask_delta.mjs`](../../tools/erosion-oracle/hierarchy/lake_mask_delta.mjs) against t18kcu9s's rivers and lakes:

- Rivers (within half-width + 40 m of every river point, four windows with rivers, up to 23 000 cells): no change,
  0.00 m (the gullies are held short of the water).
- Lakes, inside their own masks (shore band included): six windows no cell crosses the level; the two alpine lake
  windows 28 of 133 000 (w1) and 40 of 136 000 (w2), each ending 0.01-0.9 m above the level: the waterline moves by
  one 6 m cell on steep shores. No new islands, no dry beds, no water on land.
- Elsewhere the ground changes up to 25 m (p99 3-17 m), on steep slopes away from water.
