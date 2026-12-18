# Rivers and lakes in motion (2026-12-18, evening)

Export t18kcu8r. All changes are uncommitted, on top of checkpoint 8518d7c and the earlier uncommitted session.

Verification was done in motion, not with still frames:
- [burst.mjs](../../tools/perf/whitewater/burst.mjs) steps the game on a fixed clock and records 30–60 frames per pose. It measures blinks and oscillation along the waterline, takes per-pass GPU timestamps, and can A/B a setting within one session.
- With `SIMREAD=1` it also reads the simulation back every frame ([wwVertexJumps](../../tools/perf/whitewater/wwProbe.js#L451)).
- [stutter.mjs](../../tools/perf/whitewater/stutter.mjs) records real-time frame pacing, GPU readbacks and long tasks while the camera moves.

All numbers are in [measurements.json](water-motion-2026-12-18/measurements.json).

## Status

| Goal | Status | Root cause |
|---|---|---|
| No flicker at the waterline | **fixed** at n2, n5, n6 and 12 random rivers | the drawn surface jumped when a shore cell crossed the solver's 2 cm wet/dry threshold |
| Foam from the simulation, carried continuously, no cycling, rocks as obstacles | **fixed** | the solver made the bake's foam evenly everywhere, and the drawn foam kept a baked floor; the only visible structure was a pattern that repeats every 1.2 s |
| No water on land beside rivers and lakes | **fixed** at n3, n6, n1 | rivers: the shallow margins kept the land's grass under the water. Lakes: micro-relief dips under the lake level filled from the lake sheet |
| Clean borders where mires meet water | **improved**; n4's outer line is the carved bank's own shading (follow-up below) | same shore rule as the row above |
| No frame stutter / no real cost | **fixed** (follow-up below); simulation compute +0.1–0.2 ms | every 120 frames the frame waited for the GPU to finish its whole queue (`popErrorScope`), 66–78 ms when the GPU is the bottleneck |

## 1. Waterline flicker

[whitewaterSurface.wgsl.js](../../core/renderer/water/whitewaterSurface.wgsl.js) placed each vertex by a switch on the cell's state. Depending on whether its depth was above or below hmin (2 cm), a vertex took one of four heights:
- its own water level;
- the mean level of its wet neighbours;
- 0.4 m under its bed;
- the baked level W.

Thin water at a shore crosses hmin every few frames. The readback over 20–30 still frames shows, per frame, 84–107 vertices jumping more than 10 cm within 1.5 m of the baked shoreline (n2, n5). Each jump moves the waterline 10–40 cm in a single frame, which is the rapid z-fighting-like flicker in the owner's frames. Deeper in the water nothing jumped.

**Fix: the drawn surface is a continuous function of the simulated state.**
- A cell's water counts as a surface of its own in proportion to its depth: none at hmin, all from 6 cm ([ownShare](../../core/renderer/water/whitewaterSurface.wgsl.js#L69)).
- A drier cell takes the share-weighted level of its 3×3 neighbourhood ([levelAbout](../../core/renderer/water/whitewaterSurface.wgsl.js#L73)).
- The baked-level fallback for drained cells is continuous too ([lost](../../core/renderer/water/whitewaterSurface.wgsl.js#L133)).
- The normal uses two reads per neighbour ([etaBeside](../../core/renderer/water/whitewaterSurface.wgsl.js#L86)).

Waterline oscillation per frame, measured with grass off. The band is 10 px either side of the water's edge, and a count is a rise over k frames followed by a fall over the next k, or the reverse.

| Pose | Old (lags 1 / 2 / 3) | New |
|---|---|---|
| n2 | 0.025 / 0.013 / 0.019 % | 0 / 0 / 0 |
| n5 | 0.070 / 0.048 / 0.027 % | 0 / 0 / 0 |
| n6 | 0.020 / 0.023 / 0.011 % | 0 / 0 / 0 |

Vertex jumps over 5 cm went from about 85–110 per frame to 0. Cells still cross hmin in the solver, but that no longer moves the drawn surface.

At n5, magnified at your circle (left old, right new; 30 frames at 30 FPS): [waterline-n5-before-after.gif](water-motion-2026-12-18/waterline-n5-before-after.gif)

**Random survey.** 12 seeded random river views across the region, still camera, grass off: [contact sheet](water-motion-2026-12-18/survey-12-random-rivers.png).
- 11 of 12 views show at most 0.001 % per frame.
- s03 (a steep rapid) showed 0.006 / 0.023 / 0.047 %. With spray hidden it falls to 0.0003 / 0.007 / 0.008 %, and what is left sits in the fast foam, not at the banks.

## 2. Foam

What the solver did:
- Since checkpoint 8518d7c it made the bake's foam (stream power) evenly over every reach (`reachSrc`).
- The drawn foam kept 35 % of the baked foam as a floor.

The near foam was therefore an even field. At n5 the foam debug view is a flat 0.3–0.45 across the river. Its only visible structure was the lace pattern. The lace cross-fades two phases on one clock (T = 1.2 s), and each phase started over where it began. So in steady flow every place returned to the same image every 1.2 s.

Measured as the mean brightness change between frames 1.2 s apart divided by the change at 0.6 s, a repeating image scores near 0:

| Pose | Before | After |
|---|---|---|
| n5 | 0.05 | 1.1 |
| r304 | 0.33 | 0.79 |
| r119 | 0.19 | 1.05 |
| r185 | – | 1.2 |

**Fix:**
- **Foam formed by the solved flow** ([whitewaterSim.wgsl.js](../../core/world/water/whitewaterSim.wgsl.js#L409)).
  - The existing breaking terms stay: Froude number, convergence, surface slope, and rock faces.
  - The reach's own whitewater is made in proportion to how hard the solved water spends its fall: the cube root of friction's work, n^(2/3)·|u|/h^(4/9) ([flowWork](../../core/world/water/whitewaterSim.wgsl.js#L66)). It is taken against its 16 m block's mean ([workAt](../../core/world/water/whitewaterSim.wgsl.js#L290), [blockMean](../../core/world/water/whitewaterSim.wgsl.js#L469)).
  - Each block makes the bake's amount, so the edges of the simulated area still match the far tier. Within a block the flow decides where the foam goes: more in chutes, over bumps and round rocks; less in eddies and in the wake behind a rock.
- **Carried without smearing:** foam is advected with a clamped Catmull-Rom sample ([cubicF](../../core/world/water/whitewaterSim.wgsl.js#L146)). Bilinear advection spread a metre-wide patch within a second.
- **Close by, the foam is the solver's alone** ([rockFoamFloor 0](../../core/world/water/WhitewaterSim.js#L70)).
- **The lace no longer cycles:** each place has its own phase, and each phase starts on a fresh stretch of the pattern each time it restarts, while its weight is zero ([whitewaterLook.wgsl.js](../../core/renderer/water/whitewaterLook.wgsl.js#L189)). Nothing repeats, so no 2–3 states.

Before and after (left before, right after):
- n5 (gentle): [foam-n5-before-after.gif](water-motion-2026-12-18/foam-n5-before-after.gif)
- r304 (12 % slope, 38 m³/s): [foam-r304-before-after.gif](water-motion-2026-12-18/foam-r304-before-after.gif), [still](water-motion-2026-12-18/foam-r304-still.png)
- r119 (rock in the current): [foam-r119-before-after.gif](water-motion-2026-12-18/foam-r119-before-after.gif)
- r119's foam field, baked (left) against simulated (right): [foam-r119-field-baked-vs-sim.png](water-motion-2026-12-18/foam-r119-field-baked-vs-sim.png). The same mean, but piled in the chute at the rocks, carried downstream, and thin in the big rock's wake.

## 3. Water on land, grass under water, mire bed

**Rivers.** [riverCarveShoreProfile](../../core/world/water/riverCarve.wgsl.js#L152) followed the October rule, "the visible waterline stays grassy": the bed only turned to mud from 0.05–0.45 m depth. The grass and props read the same bed share. So every shallow margin kept the land's cover under its water: grass in the river, the river reading as spilled over the meadow (n3, n6), and the mire's ground mottling the bed (n4).

Now the bed covers all the water and carries on onto the land. It gives way to the ground over a band 0.2–1.6 m from the waterline, 1.2–4 m wide, varied along the shore by broad noise, with a ragged edge from fine noise ([RIVER_SECTION.shore](../../core/world/water/riverSection.js#L75)). The grass and props follow it.
- n3, HEAD (left) against now: [shore-n3-head-vs-now.png](water-motion-2026-12-18/shore-n3-head-vs-now.png)
- n6: [shore-n6-before-after.png](water-motion-2026-12-18/shore-n6-before-after.png)
- n4: [shore-n4-before-after.png](water-motion-2026-12-18/shore-n4-before-after.png)

**Lakes (n1).** The drawn ground's micro relief is held against the water level, and the room a dip gets grows away from the shore: a bank sloping away ([riverCarveMicroAt](../../core/world/water/riverCarve.wgsl.js#L107)).
- For a river that is right: the field draws only water connected to the channel, so a hollow beside it stays dry.
- A lake sheet draws its level wherever the ground is below it inside its mask. Dips that went under the level filled: the round sheets of water over the meadow.
- Inside a lake's mask, dry ground now stays above the level however far from the shore.
- [lake-n1-before-after.png](water-motion-2026-12-18/lake-n1-before-after.png)

**Open, n4's outer brown line.** The river there runs 1.1–1.5 m below the mire plain. Its carved cut bank is steep enough (slope about 0.08–0.25) for the terrain's ordinary slope rule to give it gravel and bare ground: [ground contours and shore distance](water-motion-2026-12-18/n4-shore-distance-map.png). It is not water and not the bed. Options are a gentler bank section in flat mires, or accepting it. I did not add a water-specific exception to the slope rule.

## 4. Cost and stutter

**GPU per fenced frame, simulation passes** (labelled compute passes, reliable). My changes add +0.09 ms at n2 (55 blocks), +0.15 ms at r304 (92 blocks) and +0.23 ms at n4 (118 blocks). These come from the foam's cubic transport and its per-block mean.

**Surface draw** (same-session A/B, simulated surface drawn against hidden):

| Pose | HEAD | Now |
|---|---|---|
| n2 | 1.36–1.46 ms (305–309k px) | 1.38–1.41 ms (321k px) |
| r304 | 0.91–1.11 ms (308–352k px) | 1.53–1.55 ms (474k px) |

The per-pixel cost is unchanged, so the vertex and look changes add nothing measurable. At r304 HEAD's simulation covers a varying 250–540k pixels from run to run; the rest is drawn by the mid-range mesh.

**Whole-frame spans** vary about ±1.5 ms between runs of the same code, which is more than any of these differences. For example, r304 over five runs: HEAD 21.5 ± 1.4 ms, now 23.5 ± 1.5 ms, with different simulated coverage.

**Stutter.** Real time, 30 s with the camera moving along the river at n2:

| Speed | HEAD: gaps over 50 ms | Now: gaps over 50 ms |
|---|---|---|
| 1.5 m/s | 8 | 2 |
| 8 m/s | 3 | 1 |

There were no main-thread long tasks over 50 ms in any run. The remaining stalls exist in HEAD too:
- every few seconds one frame's `render()` waits 70–95 ms;
- in that frame every GPU readback waits about 55 ms;
- so it is one slow GPU frame, not the main thread.

It did not occur in the instrumented run, so its source is **not yet identified** (stutter.mjs records which readbacks coincide).

**Previous session's uncommitted work.** I reviewed it for cost against HEAD. Grass scatter is cheaper at n2 (1.86 → 1.54 ms). The simulation passes are equal, and the spans are within noise. Nothing showed a cost without a gain, so nothing was reverted.

## Changed this session

- [whitewaterSurface.wgsl.js](../../core/renderer/water/whitewaterSurface.wgsl.js): the continuous surface
- [whitewaterSim.wgsl.js](../../core/world/water/whitewaterSim.wgsl.js) and [WhitewaterSim.js](../../core/world/water/WhitewaterSim.js): foam sources, cubic transport, block-mean work, no floor
- [whitewaterLook.wgsl.js](../../core/renderer/water/whitewaterLook.wgsl.js): lace phase
- [riverCarve.wgsl.js](../../core/world/water/riverCarve.wgsl.js) and [riverSection.js](../../core/world/water/riverSection.js): the shore bed, the lake micro hold
- Tools: [burst.mjs](../../tools/perf/whitewater/burst.mjs), [stutter.mjs](../../tools/perf/whitewater/stutter.mjs), [wwProbe.js wwVertexJumps](../../tools/perf/whitewater/wwProbe.js#L451)

Tests: 932 of 933 pass. The remaining one, [fieldGroupsPrototype.test.js](../../tools/perf/riverBanks/fieldGroupsPrototype.test.js), times out only under the parallel run (3.8 s alone against a 5 s limit, the same at HEAD).

## Follow-up (same evening): the open items

### Stutter: fixed

Every 120 frames, [frontend.js](../../core/renderer/frontend/frontend.js#L982) awaited `popErrorScope()` and then discarded the result. A scope resolves only once the GPU has finished all the work queued before it.

At the owner's screen size (1728×1117 at device pixel ratio 2, a 3456×2234 canvas), the GPU is the bottleneck at about 42 FPS and 2–3 frames are queued. Each of the 11 pops in 30 s then took 66–78 ms. Each of the 8 slowest frames (71–79 ms) contained one pop. That is a hitch every three seconds.

At 1320×767 the GPU keeps up, a pop takes 1–2 ms, and the hitch disappears. That is why it came and went in my earlier runs.

The scope is still popped and reported, but no longer awaited:

| Run (30 s, moving at n2, 3456×2234) | Gaps over 50 ms | Longest gap | Slowest frame |
|---|---|---|---|
| Before, 1.5 m/s | 10 | 94.5 ms | 78.7 ms |
| After, 1.5 m/s (two runs) | 0, 0 | 32.4, 33.4 ms | 5.0, 5.1 ms |
| After, 8 m/s | 0 | 34.4 ms | 7.0 ms |

The median gap stays 23.6 ms. The scope still resolves after about 70 ms in the background, but no frame waits for it. Measured with [stutter.mjs](../../tools/perf/whitewater/stutter.mjs) (`DPR=2`).

### n4 outer brown line: the cut bank's own shading

I tested each candidate by rendering n4 with it switched off ([n4-outer-line-tests.png](water-motion-2026-12-18/n4-outer-line-tests.png)). The panels:
1. as drawn;
2. the ground with the water hidden;
3. the mud (bed) weight at 0;
4. the mire's peat at 0;
5. the slope gravel and bare ground at 0;
6. bed share (red) and peat (green) as the terrain pass reads them.

The line stays in every panel. It is not peat, slope material or the bed, so it isn't a material at all. It follows the steepest face of the carved bank (ground contours bunched in the [map](water-motion-2026-12-18/n4-shore-distance-map.png)): the river runs 1.1–1.5 m below the flat mire, and its bank face is lit and seen differently from the flat ground.

The brown band at the waterline is the bed carried onto the land, as asked. The bed share is right across the whole channel (panel 6).

The line can only be removed by changing the bank's shape: a gentler, wider bank where the river is incised into flat land. That changes the carve's section design, so it's your call. The bank variety (cut banks, ledges, no bank) is there because you asked for variety earlier.

### Found on the way, not fixed: riverbeds in the far tier

The terrain pass's far tier (from about 1.4 km, or on tiles flagged far) colours the ground from the land cover alone: [terrainPass.wgsl.js](../../core/renderer/terrain/shaders/webgpu/terrainPass.wgsl.js#L642). Riverbeds there are drawn in the land's colour.

The far tiles carry no bed data (the flat tier skips the bed texture), so fixing this means generating it for them. It shows only where distant water is shallow enough to see through.

## Second follow-up: rocks, foam look, lakes, river coverage

### Black shapes on rocks: fixed

The black wedges were NaN normals in the stone's own shape, not shading or water. [rockShape](../../core/renderer/water/whitewaterProps.wgsl.js#L96) takes a soft minimum over the stone's fracture faces, and it summed exp(−(r − 0.6)/wear) from a fixed 0.6. At a wear of 0.03, a direction reached only by grazing faces had every weight below 1e-38. The summed normal then had length 0, and `normalize` produced NaN for whole triangles.

The minimum is now taken from the nearest face. It is the same shape, but no weight underflows. Isolated with the water surface hidden and a normals debug view: [foam-rocks-before-after.png](water-motion-2026-12-18/foam-rocks-before-after.png).

Two related changes:
- A stone below its widest outline now goes straight down into the ground, instead of curling in under itself where the ground falls away.
- A dry simulation cell inside a stone hides its vertex under the lower of the stone and the water ([whitewaterSurface.wgsl.js](../../core/renderer/water/whitewaterSurface.wgsl.js#L122)).

### Foam: follows the flow around rocks; looks less blotchy

The foam field did react to the rocks: it carried a plume behind the rock line and behind each rock. The drawing hid it in two ways:
- the foam reached the pixel through the mesh, interpolated linearly over each 0.5 m triangle, so it came out blurred and stepped in diamonds;
- coverage was a noise pattern against a threshold that moved little with the foam, so the reach's even share drew similar blotches everywhere, and a plume behind a rock was only whiter.

Now:
- The simulated foam is sampled at each pixel ([whiteFoamAt](../../core/renderer/water/whitewaterSurface.wgsl.js#L188)).
- Its own contours set where foam is solid and where it ends, and the pattern only roughens the edges. A dense field keeps dark holes, and thick foam has lumps carried by the flow ([whitewaterLook.wgsl.js](../../core/renderer/water/whitewaterLook.wgsl.js#L301)).
- Spray and mist are thrown only where the flow breaks (supercritical), not by foam amount, and fade out close to the camera. Over a rapid they had stood as a white haze over the near water.

Compare: [rocks](water-motion-2026-12-18/foam-rocks-before-after.png), [n5](water-motion-2026-12-18/foam-n5-look-before-after.png), [r304](water-motion-2026-12-18/foam-r304-look-before-after.png).

Checks:
- Still no cycling: the 1.2 s / 0.6 s ratio is 1.06 at the rock pose.
- Still no waterline flicker: 0 at lags 1–3 at n5.
- Cost: the simulated surface takes 1.80–1.83 ms against 1.60–1.63 ms in the earlier state, at r304 (475k simulated pixels, interleaved in one session). So +0.2 ms. A per-pixel Catmull-Rom cost +0.8 ms, so the sampling is bilinear.

The finest foam detail is still the procedural lace, about 0.6 m. Close up it reads soft.

### The two lakes are one lake (export defect, open)

At −126779, 8263, 32960 both water bodies belong to lake 407 (level 124.76 m). The export counts the strip between them as the lake's own water (`body`), but the ground there stands 0.4–2.2 m above the level. So the drawn lake shows as two basins split by a grass ridge. No river is meant to join them.

The lake's level, or its body mask, disagrees with the ground it was re-solved on ([refineLakes.mjs](../../tools/erosion-oracle/fine/refineLakes.mjs)). Not yet investigated.

### No more rivers after a while (data coverage, not a memory quota)

t18kcu8r carries 355 rivers, only inside its exported windows, each about 100 km across. River points lie up to 118 km from their common centre, and outside the windows the export has none. The game keeps every exported river and lake on the CPU and streams lake slots to the GPU, so nothing is purged.

A planet-wide river network needs the export pipeline run over the whole planet (the open item "per-region lake/river files").

## Third round (2026-12-19): lake basins, whitewater, shore lobes, creeks

Checkpoint commit 01d0a2a precedes this round. This round is uncommitted. To see the stepped rivers, use `?oracle=t18kcu9s`.

### Lake 407 and multi-basin lakes (investigated; fix designed, not yet run)

[refineLakeLevel](../../tools/erosion-oracle/fine/lakeSpill.mjs#L79) sets a lake's level from its main basin's sill. It then keeps every separate basin that held the solve's water at that same level, with no check that the flow can pass between them.

Lake 407's inflow (river 324, 4.15 m³/s) ends in its far basin, and its outlet (river 323) leaves the near basin about 2.7 km away. The saddle between them is only about 6 cm above the level, so the drawn water stops at a grass strip.

Across the export, 93 of 1,678 lakes have several basins (42 % of lake water). In 10 of them water passes through, from an inflow to an outlet.

The fix, in refineLakes: where the inflow's basin is not the outlet's, the inflow basin stands at its own sill, and a stream carrying the inflow crosses the lowest saddle (`waterPaths`) to the outlet basin. That replaces the "necks" refineLakes drops today. It needs a refineLakes run (about 15 minutes).

### More whitewater: rapids and pools (new export t18kcu9s)

- **New tool:** [riverSteps.mjs](../../tools/erosion-oracle/fine/riverSteps.mjs) (tests in [riverSteps.test.mjs](../../tools/erosion-oracle/fine/riverSteps.test.mjs)) rewrites the export's levels. It covers 60 % of rivers (chosen per river) and only reaches steeper than 0.4 % and not already steeper than 8 %.
  - Each segment falls 1.2–2.2 m, and 60–85 % of that falls in a 6–18 m rapid at its head; the rest of the segment is a calmer pool.
  - Levels are never raised, and segment ends keep their levels. Banks, lakes and junctions are untouched, and the channel is cut at most 1.99 m deeper at a pool's head.
  - Result: 185 rivers, 2,501 rapids, rapid slopes of 3.5 / 7.4 / 17 % (10th / 50th / 90th percentile).
- **The river field had been undoing the steps:** it limits a level's fall to 1.5× the river's own fall over 80 m, which averaged each rapid into a gentle ramp. Now 24 m ([riverField.js](../../core/world/water/riverField.js#L153)). A one-station drop in the data still becomes a ramp of 10 m or more, not a wall.
- **Foam lives about 5.5 s** (decay 0.18/s, was 0.35/s), so rapids and rocks trail foam for tens of metres. The reach's even share is unchanged.
- Compare: [river 273 from above](water-motion-2026-12-18/rapid-273-above-before-after.png), [looking up into the rapid](water-motion-2026-12-18/rapid-273-upstream-before-after.png), and the [12-view survey on t18kcu9s](water-motion-2026-12-18/survey-stepped-t18kcu9s.png), where nothing broke.
- **Still short of a real cascade:** a 2.7 m step over 12 m shows rocks out of the water, a white band and foam downstream, but not yet a visibly tumbling fall. The solver's surface needs to follow the steeper level through the step, its foam terms need to answer to the steepness, and spray needs to come off the lip.

### Shore band: lobes

A mid-scale noise (lobes of about 15–30 m) pushes the bed's band up to 3× further onto the land in places. Its edge is roughened at a second, finer scale ([riverCarveShoreProfile](../../core/world/water/riverCarve.wgsl.js#L155)): [n3 before/after](water-motion-2026-12-18/shore-lobes-n3-before-after.png).

### Procedural creeks (investigated, not built)

The river field bakes 2 m texels, and its narrowest drawn channel is 4 m. The nearest terrain vertices are about 1 m apart. So:
- creeks 4 m and wider can go in as extra river records: offline, routed up the ground from a river bank, with a spring pool at the head and their discharge added downstream (a wider river);
- the 1–3 m creeks you describe need their own analytic carve evaluated in the height function. Neither the 2 m field nor the mid-range mesh can draw them, and the near simulation inits from the field.

A first version as 4 m streams 10–60 m long is the practical next step.
