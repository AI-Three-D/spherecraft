# Water redesign (from 2026-12-14)

> **Superseded later on 2026-12-14** by [SIMULATION_HYDROLOGY_PLAN_2026-12-14.md](SIMULATION_HYDROLOGY_PLAN_2026-12-14.md).
> The owner chose to make the water come from the erosion simulation instead. The export-side work below (re-solve
> on the drawn ground, relief noise, peat) is on hold. The look criteria here still apply.

The owner's verdict on t18f: the terrain's landforms are good, but the rivers and lakes are "nowhere near good enough".
This file is the plan and the running record. Fallback: commit `b9b9f59`, tag `fallback/terrain-t18f-2026-12-14`;
the t18f export is read-only and stays as it is.

## What has to change (the owner's criteria, views w1-w7 in tools/erosion-oracle/game/poses.json)

| | Criterion | Views |
|---|---|---|
| 1 | Lake shapes: no smooth blobs, straight sides or sharp corners; shores with detail from afar | w1, w2, w4, w7 |
| 2 | No regular "sine wave" waterline close up | w4 |
| 3 | Rivers in mires: no dry "border" strips; the pools beside them join them, or there are no pools that close | w3, w5, w6 |
| 4 | Rivers vary along their course: width, meanders, ponds and wider spots | w5 (10-30 km of the same) |
| 5 | Mountain rivers: whitewater, highland and alpine lakes with outlets that cascade down to the lowlands | w2 |
| 6 | The zipper, last | |

## Causes (diagnosis 2026-12-14)

- **The water is computed on a ground smoother than nature's.** The game draws the oracle's ground as a cubic
  B-spline of ~200 m nodes; on gentle ground it has no relief below that scale (the meso gullies are on slopes only).
  A lake's shore is where its level meets the ground, so it is the spline's own contour: blobs, and straight sides
  where the spline is a plane. The export found 4,096 lakes in the spline's hollows, only 23 of them on the
  oracle's own lakes.
- **Lake water is clipped to the export's mask** (waterWgsl.js waterLakeHitIn: within a few metres of its signed
  distance), so finer ground could not shape a shore even where it existed.
- **Mire pools are a material, not water.** The ecology field's pools (ecologyWriter.wgsl.js, terrainPass.wgsl.js
  floorPool) are a noise pattern shaded dark; they have no level, so a river can never meet them, and the river
  field's banks show as a strip between.
- **One width per reach.** riverStations takes the export's half-width from Q; the game's variation is mild.
- **Few mountain rivers.** 6 % of river length above 500 m, 1.4 % above 1,000 m; a river starts at 0.25 m3/s and the
  oracle has ice over ~37 % of the land.

## Plan

1. **One ground for water and drawing** (in progress). A low relief of gentle ground, knolls and hollows a few
   metres high and 40-640 m across, defined once (core/world/terrain-generator/groundRelief.js) and added both to
   the ground the export computes its water on (levelGrid.mjs drawn) and to the ground the game draws
   (planetCutPreview.wgsl.js oracleHeight_d). Its parameters travel in the export's oracle.json, so older exports
   draw unchanged. Then lake water from the rendered ground, with the mask a safety net, and the sine wave traced.
2. **Lake population by construction.** Check which lakes the relief makes and where; no lakes made by the drawing
   alone; highland lakes kept where the ground holds them, with their outlets drawn.
3. **River form.** Width, pools, riffles and ponds from the floor and the gradient; mire rivers at the mire's level
   with their pools joined (or no pools beside them); steps and whitewater on steep reaches; mountain runoff, ice
   and the start threshold re-checked so mountain rivers exist.
4. **The zipper.**

## Record

### Step 1: ground relief (t20a)

- `groundRelief.js`: AMPLITUDE x gentle x rock x patch x fbm. The fbm has 5 octaves, 640 m first wavelength and
  gain 0.62 (Hurst ~0.7), divided by its measured spread (0.143). gentle is 1 below a 2 % slope and 0 above 10 %.
  rock runs 0.6 (soft) to 1.25 (hard, the export's hardness). patch runs 0.25 to 1 in 4 km patches.
  First amplitude: 3 m.
- `noiseLibraryJs.js`: the shaders' Perlin noise and metric sphere fbm in JS, checked against values the GPU gave.
- Export t20a: t18f's atlas (oracle.bin.gz copied unchanged) with `relief` in its oracle.json, water solved anew.
- t20a's first round: 168,155 hollows (t18: 15,834) and 20,592 lake candidates (8,360). The 4,096-lake cap kept
  only river-fed lakes, and dropped river-fed hollows up to 2.7 m deep, which the rivers would cut through. The cap
  is now 16,384, shared by the export (flowRivers.mjs MAX_LAKES) and the game (oracleWater.js ORACLE_MAX_LAKES,
  gameEngine.js). That is 256 mask layers of 64 masks, WebGPU's least maxTextureArrayLayers.

### Mountain water (found while diagnosing w2)

- The alpine lake (w2, t18f lake 113) is a closed lake. Its inflow is 0.13 m3/s, the climate there is warm and
  subhumid (20.8 C, 88 mm runoff, 792 mm lake loss), and rivers start only at 0.25 m3/s. Only 1,601 of 4,096 lakes
  had an outlet river.
- Today's water had no orographic precipitation or lapse rate, although the oracle eroded with both (climate.py
  relief_climate, tectonics.py GlacierClimate). The L1 ground lies a median 727 m from the game's, for which the
  temperature is given. Median runoff by height, before and after adding both:

  | Height | Before | After |
  |---|---|---|
  | 500-1,000 m | 47 mm | 113 mm |
  | 1,000-2,000 m | 20 mm | 256 mm |
  | 2,000-4,000 m | 21 mm | 892 mm |

  The lowlands barely change; the land's total runoff rises 11 %. `FLOW_OROGRAPHIC=0` restores the old climate.
- Channel heads: on ground steeper than 5 %, a river begins at qMin (0.05 / S)^2, at least a tenth of qMin (the
  slope-area threshold of channel heads, Montgomery & Dietrich). Before, a mountain brook began only where it
  gathered as much water as a lowland river. `FLOW_HEAD_SLOPE=0` turns it off.
- Export t20b: t20a's ground with these three changes.

### t20b: what it changed (renders w1-w4, w7; rule-chosen views)

- Rivers: 25,282 reaches, 29,585 km (t18f 5,670 and 14,051). Share of river length above 500 m 37 % (t18f 6 %),
  above 1,000 m 16 % (1.4 %); river km steeper than 10 %: 10,956 (689). Lakes above 500 m with an outlet river: 665
  (66). Rule-chosen views (largest fall of the outlet's first 3 km, lakes >= 0.5 km2 above 500 m): a lake at 665 m
  drains through a rocky slot with boulders and white water down to the lowland mire plain. The slot is too uniform
  (a canal): to do.
- The w2 lake (t20b lake 178) is still closed: it is a pool of a closed hollow whose whole catchment brings 0.21
  m3/s, less than the hollow loses over its area in that warm subhumid climate (20.8 C, P 716 mm, PET 1,420 mm).
  The climate closes it, not a rule.
- Small lakes the relief makes (gentle ground) have irregular, natural outlines. The large valley lakes (w1 lake
  290, w7 lake 4612) kept smooth or straight shores. Measured in the game (shoreProbe: the natural ground on a 6 m
  grid over the lake's frame against the lake sheets' rule): every shore texel of both lakes has dry ground on its
  land side, so the drawn shore is the ground's own contour, not the mask's edge. The ground there had no detail:
  the relief faded out over 2-10 % slope and the gullies came in over 4-35 % (at 10 % they are at 9 %); lake shores
  on valley sides of 7-15 % lay in the gap, on the spline's contours, and w7's lake lies in one of the oracle's
  straight valleys.

### Relief v1 slope band (t20c)

- The relief now fades out over the gullies' own band (oracleDetail.wgsl.js ORACLE_GULLY_SLOPES, 4-35 %), by the
  same smoothstep: each slope has the relief's share or the gullies', none without either. On a slope the relief's
  own gradient (0.03-0.07) is gentler than the ground's, so it makes no hollows there; it moves a contour by its
  height over the slope (bays and points). Still too steep for it: straight V-valley sides at 30 % and more, where
  the gullies end above the valley's foot (DETAIL.foot) and a lake's shore is straight (rule-chosen view h3): to do.
- Export t20c: t20b's settings with the new band.

### Relief and mires (found with t20a/t20b, not yet changed)

- The relief made the flattest ground less flat, and the drainage wetness (wetness.mjs: q / tan b) fell: land wet
  share 0.147 (t18f) to 0.090 (t20a) and 0.095 (t20b); at w5 from 1.00 to 0.36, where t20a found a lake instead of
  the mire. A mire's surface is peat, which fills the hollows of the ground under it: the relief should give way
  where the ground before it is wet through (not counting open water: the old lakes' basins must keep their relief).
  The game's height passes do not bind the wetness texture (regionalTerrain.js: binding 7 is the shading's alone;
  with it in the height inputs the water's samples read 0 m), so this needs the height inputs to carry it, checked
  in every pass.

### Rivers in mires: the border (diagnosis)

- Probe across the w6 river (t18f, natural and carved ground on a 0.5 x 1 m grid): no ground is raised (no
  containment levee). The channel is a shallow cut, at most 0.44 m deep and ~8 m wide, in a mire as flat as a
  table; its sides slope 0.1-0.2. The terrain's rules then draw it: pools only on flat ground (terrainPass.wgsl.js
  poolFlat: none above 0.03-0.1), gravel in patches from 0.075 (wGravel), so the cut's own sides are the brown
  strip and the pools stop short of the water. The river's water colour is one for all water (WaterParams.absorption,
  deepColor): clear, while the mire's pools are peat-brown (marshWater).
