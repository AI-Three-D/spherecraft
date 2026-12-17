# Fine-window water: night of 2026-12-15/16

Follow-on from the fine-window approach (game ground baked at 25 m in a 103 km window, water solved by fill-spill-merge,
exported with `WATER_ONLY=1`). The goal tonight was rivers that join their sea, lake or river in the game, judged in
the game and not only from above, and a second region to show the method is general.

Nothing is committed. t18/t18f, l1-t18 and the fallback tag were not touched. Every export below has a new name.

## What to look at first

| | Export (game `?oracle=`) | Pictures |
|---|---|---|
| Lowland, region r2 | [t18kcr12](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/game/t18kcr12) (with wetness) | [six views](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r12-six-views.jpg) |
| Mountains, region y1 (new) | [t18kcy2](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/game/t18kcy2) | [eight views](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/y2-mountain-eight-views.jpg) |
| Before and after (r6 → r11) | | [sea mouth](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-vs-r6-a-sea-mouth.jpg), [mire river](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-vs-r6-b-mire-river.jpg), [meander](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-vs-r6-c-meander.jpg), [lake outlet](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-vs-r6-d-lake-outlet.jpg), [steep river](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-vs-r6-e-steep-river.jpg), [lake inflow](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-vs-r6-f-lake-inflow.jpg) |
| Meanders from above | | [old vs new over hillshade](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-meander-plan.png) |
| With wetness | | [six views](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11w-wetness-six-views.jpg), [mire plain without and with wetness](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r11-mire-plain-top-nowet-vs-wet.jpg) |

## What changed

All of these apply to every river in the export. None is a fix for one place.

1. **The sea is the sea the game draws.** The game floods all ground below -50 m that is connected to the ocean. The
   window's sea mask now matches: below-sea ground 8-connected to L1 ocean cells. Before, 3.5 km² of flooded coastal
   flats in r2 counted as land, and rivers ran across them.
   Code: [water_lab.py](spherecraft/tools/erosion-oracle/fine/water_lab.py).
2. **Rivers end exactly on their junction node.** Reach ends are the nodes themselves, not smoothed. Tributary end to
   the river it joins: median 15.2 m and max 22.1 m before, 0.0 m now in both regions. A reach that leaves a lake and
   returns to the same lake is that lake's shore and is no longer exported (r2: 2,732 → 2,491 reaches).
3. **Meanders** where the ground is gentle and the channel wide enough
   ([meander.mjs](spherecraft/tools/erosion-oracle/fine/meander.mjs)):
   - a Kinoshita curve along the smoothed valley line, with wavelength about 11 channel widths;
   - the swing fades with slope and grows with width;
   - each side's room is the drawn ground within 2 m of the water's level, and stops at other lakes.

   Median sinuosity, r2:

   | Q band (m³/s) | before | after |
   |---|---|---|
   | 0.05–0.5 | 1.08 | 1.08 |
   | 0.5–3 | 1.08 | 1.19 |
   | 3–30 | 1.13 | 1.31 |

4. **Width varies along the river.** It uses the game's own `riverWidthFactor`
   ([riverSection.js](spherecraft/core/world/water/riverSection.js)) by arc length, never under half the hydraulic
   width (narrower broke 2 m texel streams). Width p90/p10 per river: 1.00 before, about 2.2–2.4 now.
5. **River levels on the drawn ground, not the conservative bake.** The window's water is solved on the SUB=4 bake
   (each node the lowest of 4×4 samples, which keeps lakes from leaking). The river levels are now taken from a plain
   bake of the same window (`DRAWN_WINDOW`; [run_window.sh](spherecraft/tools/erosion-oracle/fine/run_window.sh) makes
   both). Share of river points buried under the drawn ground (Q < 0.5 / 0.5–3 / > 3):

   | | before | after |
   |---|---|---|
   | over 0.3 m | 56 / 51 / 21 % | 10 / 14 / 15 % |
   | over 1 m | 27 / 30 / 11 % | 4 / 6 / 7 % |

6. **Windows may cross a cube-face edge.** The node lookup in the exporter and the sea and inflow forcing in the
   solver work in the window face's extended plane. The y1 window starts 1,264 nodes past its face's edge.
   - Inflow from upstream L1 cells: 10.6 → 14.5 m³/s.
   - Sea: 0 → 54k cells.
   - r2, which does not cross an edge, came out identical except at 40 outlet nodes.

   Code: [fineExport.mjs](spherecraft/tools/erosion-oracle/fine/fineExport.mjs) (`onFace`),
   [water_lab.py](spherecraft/tools/erosion-oracle/fine/water_lab.py) (`node_cells`).
7. **A tributary carries its own flow at its last point.** That point is the node of the river, lake or sea it
   enters, and it had taken that receiver's flow. A 0.16 m³/s stream widened from 2 m to 70 m over its last segment.
   There were 97 such flares in y1 and 10 in r2; now there are 4 and 2, and those come from the width variation.
   This also explains the "Q 65 river 629" from my earlier notes: it is a small stream whose last point is a big
   river's node.

## The mountain region (y1, export t18kcy2)

- 13,720 lakes and 6,199 reaches.
- Every reach ends in a lake (4,599), a river (1,484), the sea (5), the window's edge (90) or a small unpublished
  lake (20).
- Starts: 962 headwater sources, 4,423 lake outlets, 740 continuations, 3 big rivers from nowhere, 71 below unpublished
  ponds.

In the game ([eight views](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/y2-mountain-eight-views.jpg)):

- **Good:**
  - the tarn outlet at a 30 % grade: whitewater down a gully;
  - the Q 35 mountain river;
  - the Q 66 lowland river meandering between lakes, seen obliquely and from above;
  - the Q 13 link between two hillside lakes, a short cascade.
- **Not good enough:** small outlets from highland lakes (Q about 1.4, 2–4 m wide). They read as a pale trench with
  water showing only in the wider pools. The bed under them is snow-white and the water is a few decimetres deep, so
  little of the water's colour shows.

## A measurement trap I fell into (fixed in the tool)

For hours I took rivers 200–500 m from the camera to be missing in the game. They were not.
- The game's debug view 7 shows the field water there.
- With the pose tool's old 4 s settle, 4 of 5 runs shot them pale as the snow.
- With 15 s, every run drew them.

In this dense region (110 rivers, 12k field pages, a 9 s bake) the tiles regenerate with the carve after the tool's
"carved" check passes. [pose.mjs](spherecraft/tools/erosion-oracle/game/pose.mjs) now waits 15 s by default, and
`EVAL_AFTER` returns a value from the page after the shot.
[4 s, 15 s and debug view 7 at the same pose](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/y2-junction-400m-wait4s-wait15s-debug7.jpg).

Some of my earlier verdicts on y1 were made on such shots, so I re-rendered them. "Q 13 steep river beaded" is wrong:
with 15 s it is a connected cascade. "Q 65 river invisible near the camera" was the junction flare above plus this.

## Open issues, honestly

- **Lake inflow, small streams:** still a grey, uniform, path-like channel in r2
  ([six views](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/r12-six-views.jpg), view f). The same
  happens to the small highland outlets in y1. The bed under shallow water shows through, and the game's mud bed is
  too fine for the tile texture at that distance. Unresolved; next on my list.
- **Sea mouth:** the river reaches the coast and meanders there, but it still reads as a dark double band. There is a
  ring-shaped pond beside it. The flooded flats show a translucent sea over a grass-coloured seabed, which is the
  renderer's sea, not the export.
- **Mire pools beside rivers:** with wetness, the game draws its own black mire pools in wet patches. They sit beside
  the rivers without joining them (your criterion). They are the game's, not the export's water; I did not patch them.
- **Fine hairline lines along tile edges** show on white snow in some shots, and are gone once the tiles settle. They
  look like the tile streaming race in [CLAUDE.md](spherecraft/CLAUDE.md), which I left alone.
- **Planet lake cap:** the game caps lakes at 16,384. r2 and y1 together would need 22.7k.
- **Far rivers dropped:** "river segment buffer full" drops 100–370 far rivers in y1. They are the farthest, not the
  near ones.
- **Lacy shallow lakes** remain in places.

## Day session, 2026-12-16

### Seabed drawn as bed (kept; a visible game-side change, please judge)

The sea mouth's "dark double band" was two mud ruts with grass between them. The river's channel at its mouth is
cut slightly below sea level (-50.02 m against the game's -50 m ocean). Ground under the sea gets the tile category
`WATER`, which belonged to no material family, so it fell back to the first family, grass. The same rule drew the
coast's shallows as grass under translucent sea.

Ground under the sea is now the soil family's bed (mud), as the game already drew drowned seabed more than 60 m
deep (`GROUND_MEAN[G_MUD]`). This applies only when the world has a MUD category.
Code: [materialFamilies.js](spherecraft/core/world/materialFamilies.js) (`seabedCategory`),
[splatCompute.wgsl.js](spherecraft/core/world/shaders/webgpu/splatCompute.wgsl.js) (`fixedMaterialBedShare`), with a
test in [fixedMaterialBed.wgsl.test.js](spherecraft/core/world/shaders/webgpu/fixedMaterialBed.wgsl.test.js).

Before and after (left old, right new):
- [sea mouth, mire, coast from above](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/seabed-mud-ab-mouth-mire-top.jpg);
- [coast wide and low](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/seabed-mud-ab-coast.jpg).

The results:
- The river now reaches the sea as one channel.
- The coast has a shoreline with a muddy margin instead of a flooded meadow.
- New: a lighter, orange-brown band wherever the ground stands just above the water. That is the existing shore-mud
  shading, and it draws a fairly hard line at the waterline. The ring pond is now a muddy lagoon with such a line
  inside it.

### Small streams: grey paths (diagnosed, not fixed)

[Normal, water off, and debug view 7](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/small-stream-normal-dry-debug7.jpg)
of the r2 lake inflow (Q 5.7, 6–12 m wide):
- the water is there (debug 7);
- the bed under it is the dark brown mud (water off);
- the game carves the channel about 1 m into flat ground and holds the water 0.25 m under the banks
  (`containM`), with gentle banks, as you chose earlier: steep cut banks "drew dark faces".

So a 0.3–0.7 m deep stream lies almost level with the meadow under a thin film of the water's body colour, and
reads as a grey path.

I tried a physical correction: the wet bed's darkening kept to the bed rather than filled with body colour. The
stream became a brown dirt path and the lake outlet lost its blue, so I reverted it
([A/B](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/wetbed-film-ab-rejected.jpg)).

What would really change it is the stream sitting lower than the meadow, with a visible bank, plus a surface that
mirrors the sky along it. Both are your bank and water-look settings, so I did not change them on my own.

## Lake streaming (whole-planet capacity, option 1)

The game holds 16,384 lake slots; one window exports 9,000-14,000 lakes and the planet needs about 24 windows.
Every lake now stays in memory, and only the 16,384 largest as seen from the camera (patch size over distance,
residents favoured 1.5x so the edge does not flicker) are on the GPU. A lake keeps its slot while resident; a lake
leaving frees its slot for one arriving. River records keep the export's lake ids and stay the same objects, so
swapping lakes never rebakes the river field. Relisting runs when the camera has moved 2 km, before the river
field bakes, so the lakes near a new spot are there for its first bake.

- Test export [t18kcry1](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/game/t18kcry1): r2 and y1
  merged (22,714 lakes, 8,690 rivers; terrain and wetness as t18kcr12).
- In game: the streamed view matches the single-window export in both regions (mean pixel difference < 1/255)
  ([A/B](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/lake-streaming-ab.jpg)); no new errors.
- Cost: a check every 2 km is 7-25 ms on the main thread; the 110 km jump between the windows swapped 3,899 lakes
  in about 160 ms (one hitch). The selection uses a typed sort: about 30 ms at the planet's ~300k lakes.
- Memory: the 22,714 lakes' masks are 7.8 MB (planet ~100 MB). The download is the larger cost: the planet's
  lakes.json and rivers.json would be ~160 MB and ~320 MB as single files; per-region files are a later step.
- Code: [WaterService.js](spherecraft/core/world/hydrology/WaterService.js) (_publishOracleLakes),
  [WaterGpuData.js](spherecraft/core/world/water/WaterGpuData.js) (lakes no longer published leave the index),
  [regionalWater.js](spherecraft/core/world/hydrology/regionalWater.js) (closed lakes by a set: the old scan was
  lakes x rivers per publish), [gameEngine.js](spherecraft/wizard_game/gameEngine.js) (order),
  test [oracleLakeStreaming.test.js](spherecraft/core/world/hydrology/oracleLakeStreaming.test.js).
- One export with fewer than 16,384 lakes behaves as before (published once, no relisting).

## Rivers continuous, ponds joined (evening, after your review)

New exports: [t18kcr18](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/game/t18kcr18) (r2) and [t18kcy6](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/game/t18kcy6) (y1). Both open with
`?planetCut=4&labNoClouds=1&oracle=NAME`.

**Survey:** 36 ground-level views at random river points, 24 in y1 and 12 in r2
([sheet](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/river-survey-36.jpg)). Every river is continuous. No stream breaks into pieces, and no river runs as a
track through a pond.

**Dotted streams (your snow picture).** The stream was 4 m wide, narrower than the near ground mesh can draw
(vertices every ~3 m), so ground triangles stood over its water. Within 500 m of the camera nothing draws water over
them. As you agreed, only rivers of 4 m3/s and up are drawn, at least 8 m wide. Thinner flows stay natural valleys
with no water. Lakes and ponds are unchanged.
[before/after](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/min-width-snow-ab.jpg). Export settings: `RIVER_DRAW_Q_MIN=4 RIVER_HW_MIN=4` in
[fineExport.mjs](spherecraft/tools/erosion-oracle/fine/fineExport.mjs). The procedural creeks you described are
noted as later polish.

**River through the pond (your grass picture).** Three causes, all fixed
([before/after, with the "who draws" view](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/pond-river-ab.jpg)):

1. **Sea-mouth level.** A river into the sea took its last point's level as the sea's, and the river field holds
   the whole river at least that high. Rivers stood up to 1 m over the coastal flats beside them. Mouths now use the
   sea level ([oracleWater.js](spherecraft/core/world/hydrology/oracleWater.js),
   [WaterService.js](spherecraft/core/world/hydrology/WaterService.js); test in
   [oracleWater.test.js](spherecraft/core/world/hydrology/oracleWater.test.js)).
2. **Ponds below sea level.** The pond in your picture was 0.55 m under sea level. The game's sea covers all ground
   below -50 m, and the sea gives way to river-field water, so the lower pond and the river's cut showed through
   the sea. Such bodies are no longer published, rivers never go below sea level, and a river ending in one ends at
   the sea.
3. **Lake masks over passing rivers.** A lake's mask, meaning its two rings and on steep valley sides the solve's
   lowest-of-4x4 ground, reached over rivers passing it at a higher level. Cells under each river's drawn line
   (half-width + 8 m) are now off-limits to every lake that river is not part of: its source, its end, or a lake it
   meets. A river meets a lower lake it touches only if it comes down to that level within 200 m anyway. Meeting
   every such lake cut rivers up to 14 m under the ground for hundreds of metres.

Measured (river points over a lower lake's water that is not their own): r2 9.0 % -> 0.8 %, y1 0.7 % -> 0.3 %. I
looked at the worst remaining cases in game. Each is a river on a terrace beside a lake with a grassy bank between,
which reads naturally.

**The bright ring inside the pond.** Inside river-field pages the bed material followed only the field's water, and
a lake's bed ended at the field's shoreline. The bed now takes the larger of the field's and the lake's
([riverCarve.wgsl.js](spherecraft/core/world/water/riverCarve.wgsl.js)).

**Look fixes found in the survey:**
- **White scraps on calm rivers.** These were the still-water "lace" (closeLace), drawn opaque and bright. Thin lace
  is now a faint film; real foam is unchanged ([A/B](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/lace-ab.jpg),
  [whitewaterLook.wgsl.js](spherecraft/core/renderer/water/whitewaterLook.wgsl.js)).
- **Black stones.** River rocks had an albedo of 0.05-0.15, darkened further when wet. They are now grey stone
  ([whitewaterProps.wgsl.js](spherecraft/core/renderer/water/whitewaterProps.wgsl.js)).
- **Regular snake meanders seen from above.** Bend length now varies by +-50 % from bend to bend
  ([A/B](spherecraft/docs/erosion_review/simhydro_2026_12_14/fine/meander-ab.jpg), [meander.mjs](spherecraft/tools/erosion-oracle/fine/meander.mjs)).

**Still open:**
- Within a few metres of the camera, a snow bank beside a river shows the ground mesh's straight facets, and its
  step face is snow rather than soil (survey y1 b1).
- In the desert (r2 2, r2 11), cacti and boulders stand in rows. This is the prop scattering, not water.
- Per-region lake and river files for the full planet download.

## Files

Code (all uncommitted):
- [meander.mjs](spherecraft/tools/erosion-oracle/fine/meander.mjs) (new)
- [fineExport.mjs](spherecraft/tools/erosion-oracle/fine/fineExport.mjs)
- [water_lab.py](spherecraft/tools/erosion-oracle/fine/water_lab.py)
- [run_window.sh](spherecraft/tools/erosion-oracle/fine/run_window.sh)
- [pose.mjs](spherecraft/tools/erosion-oracle/game/pose.mjs)

Data:
- windows [r2-d](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/fine/r2-d) (drawn
  [r1-a](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/fine/r1-a)) and
  [y1-c](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/fine/y1-c) (drawn
  [y1-d](/Users/okkokauhanen/work/sphere/spherecraft-erosion-data/oracle/fine/y1-d));
- earlier exports t18kcr6–t18kcr11w and t18kcy1 are kept for comparison.

Commands for one region, as run:

```
DRAWN_WINDOW=$D/fine/r1-a WATER_ONLY=1 HALO=16 MIN_AREA_M2=2500 RIVER_Q_MIN=0.05 \
  node tools/erosion-oracle/fine/fineExport.mjs $D/game/t18kcgnd $D/game/t18kcr12 $D/fine/r2-d
DRAWN_WINDOW=$D/fine/y1-d WATER_ONLY=1 HALO=16 MIN_AREA_M2=2500 RIVER_Q_MIN=0.05 \
  node tools/erosion-oracle/fine/fineExport.mjs $D/game/t18kcgnd $D/game/t18kcy2 $D/fine/y1-c
```
