# River water handoff (2026-12-18)

Branch `erosion-rework`, checkpoint commit 8518d7c plus a large uncommitted working tree (`git status`). Nothing from this session is committed.
Test URL: `127.0.0.1:8000/wizard_game/standalone.html?planetCut=4&labNoClouds=1&oracle=t18kcu8r`

## Where things stand
The owner reviewed t18kcu8r and judged it **still very bad**. The previous session declared its 15 owner poses fixed, but it checked them only with single still frames from `tools/erosion-oracle/game/pose.mjs` and a survey of the simulation's error against the bake. That method misses flicker, foam cycling, stutter and frame time. Do not repeat that mistake: verify in motion (many frames, frame-time numbers) and against the owner's new poses below.

## Open defects (owner 2026-12-18 screenshots, all on t18kcu8r)
| id | camera position | look at | defect |
|---|---|---|---|
| n1 | -121790.7,-17906.4,45409.1 | -121784.0,-17906.7,45411.4 | sawtooth along the waterline; water spills over the lake's edge onto land (a sheet of water over the grass) |
| n2 | -120415.5,-20274.4,47908.3 | -120411.8,-20268.7,47910.3 | severe flicker along both river banks |
| n3 | -120362.9,-19284.5,48456.7 | -120358.8,-19280.1,48460.4 | river overflows into the surrounding terrain (water sheet wider than the channel, grass under it) |

General complaints:
1. **Foam ping-pongs between 2–3 states.** Foam is a cycled pattern animation (`whitewaterLook.wgsl.js`, `whitewaterSurface`, the foam advection phases). The owner wants foam to **form dynamically from the shallow-water simulation** (from the simulated velocity, divergence and hydraulic jumps), advected continuously, with no cycling.
2. **Foam ignores rocks.** It flows through them. Rocks (`riverFlow.js` and the field's rocks) must be obstacles in the simulation and the foam source/sink.
3. **Waterline flicker in almost every river.** Likely causes:
   - z-fighting between the water surface and carved ground where depth is close to 0;
   - the simulation's wet/dry front toggling;
   - the field-mesh/sim switch (`whiteCover` discard) or a level-of-detail switch at the shore.

   Measure it with a burst capture: `SHOTS=n` in `pose.mjs`, then diff the frames.
4. **Overflow onto land** (n1, n3). The water surface stands above the drawn bank. Candidates:
   - the river level W is above the drawn ground beside the channel; the bank is not contained (see `riverContainFloor_d` in `riverSection.js`);
   - the simulation spills (the survey's "spilled" count was about 17k cells in 24 poses, never fixed);
   - the lake fill raising levels to the sill (`refineLakes.mjs`).
5. **Mires have strange borders along the water** (the mire/water edge).
6. **Framerate stutters.** Hard requirement: **the new water must add essentially no runtime render cost over the original (ugly) rivers.** Profile the simulation steps, the whitewater props, the river-field bakes (main-thread slices; see `RiverFieldService` stats `longest`) and the grass rebuilds. The new grass tile content version forces tuft rebuilds after every tile regeneration, which could cause hitches.

## What was changed (all uncommitted; review before trusting)
- Offline: `tools/erosion-oracle/fine/refineLakes.mjs` plus `lakeSpill.mjs`. These re-solve the lakes on the game's 2 m ground and handle outlets:
  - fill each lake with an outlet to its sill;
  - reroute outlets over a crest;
  - rejoin the river downhill, or end in the destination lake, or keep the river's own course, whichever cuts less;
  - level the outlets.

  Running `node tools/erosion-oracle/fine/refineLakes.mjs t18kcu3 t18kcu8r` takes about 15 minutes and needs the server on port 8000. t18kcu4r–7r are obsolete intermediate exports.
- `riverField.js`:
  - `clipCarriedEnds` (a river's end is carried into its lake only through that lake's water);
  - widening only into still water;
  - the dry end stops at land.

  Also `RiverFieldService.js` passes `carried` to the worker.
- `riverCarve.wgsl.js`: LAKE_BED beach slope. `riverFlow.js`: lake-hold fade.
- `whitewaterLook.wgsl.js`: still water classified by Froude number. `whitewaterProps.wgsl.js`: spray proportional to foam, mist only at heavy foam.
- Grass and props:
  - `tileStreamer.js` flags bits 1–20 hold a tile content version; `drawnGround.wgsl.js` `groundTileVersion` puts it into the grass patch stamp, which fixes stale tufts after a tile is regenerated in place;
  - floor plants are multiplied by (1 − bed);
  - props are dropped where bed > 0.5.
- Mires: `MIRE_POOLS=false` (`floorLayers.js`), `mirePeat` (`biomeLandscape.wgsl.js`), softened bog tone (`terrainPass.wgsl.js`).
- Root-cause notes are in memory `river-defects-root-causes.md`.

## Tools (scratchpad, may be gone: /private/tmp/claude-501/s/651785534980/scratchpad)
- `batch.sh OUTDIR QUERY PAR POSEFILE` renders poses.
- `survey.sh` (with `surveyeval.js`) measures the simulation's error against the bake.
- `prof.sh` and `rivpts.sh` give ground, carve and level profiles.
- `tileprobe.js` reads tile textures back from the GPU.
- `window.gameEngine.waterGpuData.debugMode=6` shows which pass draws the water.

## Owner constraints
- Robust, planet-configuration-independent fixes; no spot patches, special cases or runtime hacks.
- Fix water offline where it belongs.
- No water body under 20 m.
- Carving must blend into the land.
- Check region-wide metrics and a random survey before reporting.
- Give clickable links in reports.
- Commit only when asked.
- Keep the t18/t18f exports and the fallback tag untouched.
