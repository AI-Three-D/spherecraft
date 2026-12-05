# Watershed teacher trials

[Open the comparison gallery](http://localhost:8000/valley_lab/watershed.html) with `python3 server.py` running. [Run measurements](gallery/watershed/metrics.json) include the source inputs, settings, and failed controls.

## The warm lake district

The lake district comparison uses the game's terrain and the 500-year fluvial reference from the earlier convergence study. Its 8.2 km interior supplies medium-scale hillslope structure inside a 16.4 km domain. A 730 m taper joins the older solve to the surrounding terrain. The cut retains existing lake beds and stages. The floodplain is smoothed in two dimensions over 46 m, which removes the stripes caused by assigning the whole plain to its nearest river segment.

Four centreline controls were useful. Fairing gives long straight reaches. Curvature-driven migration grows nearly even bends. Wavelengths driven by geology and cross-valley gradients add a visible change in bend size. A slower migration with three downstream response lengths gives a shorter and less tightly coiled channel. The faster version made the 22.1 km guide 41.2 km long and exaggerated bends. The slower version makes it 24.5 km. The gallery retains the slower migration and the geology-driven control.

The lab hands the actual game river-field bake one 4 m floodplain grid and the same paths and stages at every display pitch. It then uses those pages to draw the bed and water. This is an offline geometry integration test. The lab's water surface is drawn separately so the hillshade can still show the bank and bed. The preview uses the game's ground materials with lab lighting and water shading.

The 23.9 km tested trunk and three tributaries have no dry centres in 14,184 probes spaced approximately 2 m apart. The 16 m and 8 m display meshes share exact values at 263,169 common vertices, and all 4,044 baked river pages have the same digest. The independent 2 m extraction test shares 332,929 positions with zero differences in height, water level or wet status. These tests use the same canonical landform. Independently solved watershed boundaries and cube-face transitions still need verification.

Fitting stage to the low banks reduces the largest trunk-stage adjustment in the game bake from 3.81 m to 0.31 m. The deepest local river-field cut falls from 7.87 m to 6.24 m. There are six bank samples where the signed wet field and sampled bed disagree by over 4 cm. All 8,688 authored wet ground samples retain their elevations and levels. Meanders still repeat through part of the low-gradient plain. The largest upland gullies still read as flutes, and the rendered floor lacks the smaller deposition features visible in the real comparison.

## Cold lowland

The earlier planet route required a cut of about 216 m to make its native 16 m ground descend continuously. Wider search corridors still crossed a major sill. The fine terrain's actual depression is about 33.08 km², with a 247.17 m spill. Filling that depression leaves the ground in place. The other end of the spill route passes out of the sample, where a wider solve needs to carry it to the sea.

The optional planet solve input builds sparse edge constraints from the fine terrain. Each complete parent cell floods from its lowest fine point. The lowest traversable crossing between neighbouring parent cells gives their shared saddle. Priority flood uses those saddles as edge costs and resolves separate depressions at different spill levels. The constrained meshes recover the same native lake without a global reduction in the erosion budget.

| Terrain | Spill | Water area | Spill discharge |
| --- | ---: | ---: | ---: |
| 16 m native basin with corrected boundary inflow | 247.17 m | 33.08 km² | 4.25 m³/s |
| 0.92 km planet grid | 247.2 m | 33.33 km² | 4.10 m³/s |
| 0.46 km planet grid | 247.2 m | 31.36 km² | 4.50 m³/s |

The two planet runs constrained 2,642 and 11,596 directed edges respectively. Their entire coarse solve took about 4.6 and 19 seconds, including sampling the fine saddles from a saved 16 m domain. The basin table classifies every trunk's final sink. One trunk cell drains to a dry pan on the 0.92 km grid. The other trunk cells drain to the sea or a terminal lake. Global coarse heights and receivers match the archived solve bit for bit when the optional input is absent.

Whole-planet trunk agreement is 81.2% and 85.4% within 2 km with the measured saddles and raw routing heights. Smoothing the broader terrain at 1.6 km and preserving the fine-saddle neighbourhood brings those figures to **91.6% and 96.2%**, with the lowland lake still at 247.2 m. That control leaves just 41 of the coarse run's 336 mapped lakes and 84 of the finer run's 459. Restoring all mapped lake neighbourhoods from each raw planet solve recovers 301 and 398 lakes, with widespread changes in flooded area and only 85.8% agreement in the worse direction. The raw-height option remains the comparison for lake fidelity.

The fine inlet and spill trace cross six smaller native depressions. Keeping those lakes and splitting the channels at their shores reduced the deepest local river-field cut from 87.7 m to 6.9 m on the same 16.4 km display. Eleven of the twelve connectors lie within the bake bounds. The bake found no dry centres or uphill steps over 4 cm in 4,006 probes on those reaches. The maximum stage adjustment anywhere in the chain is 2.84 m. The short connectors, shallow crossings and domain edges still need closer visual review.

## Glacial coast

A separate simulation evolves ice thickness over a 14,000-year advance and retreat. It uses Glen deformation, a basal sliding approximation, abrasion and quarrying. Each implicit sweep applies conservative face transfers to keep ice thickness nonnegative. The first uncorrected run lost more ice to the sea than it received in snowfall. The corrected ice budget closes to about 10⁻¹² percent of snowfall in the finest time trials.

A flat proto coast evolves into a small inlet under ice. Starting with a fluvial landscape gives branching shoulders and a stronger trough. The 0.125-year run opens 1.48 km² of connected sea and cuts up to 213 m below the fluvial starting bed. Mean elevation changes in the 8.2 km crop were 1.67 m for 0.5 to 0.25 year, 1.09 m for 0.25 to 0.125 year, and 0.70 m for 0.125 to 0.0625 year. In the last comparison the 95th-percentile change was 3.28 m and shoreline disagreement was 0.014 km². The finest run took 14.2 minutes. The scalloped shoreline, repeated gullies and grid sensitivity leave it short of the Geiranger comparison. The code is an independent shallow-ice experiment. Inria's research reproduction was consulted for the published choice of processes. [Forming Terrains by Glacial Erosion](https://doi.org/10.1145/3592422)

Whole-window dissection is included alongside the pictures. The warm candidate adds 0.31 km/km² of incised gullies and raises 130–350 m relief from 4.2 to 27.0 m. At Annecy those values are 0.88 km/km² and 11.1 m. Much of the simulated relief comes from the transferred fluvial solve. The coast reaches 1.66 km/km² and has 49.5% of its remaining land above 35°. The measured Geiranger crop gives 0.51 km/km² and 32.5%. Those measures help explain why the coast still reads as over-dissected. The measured images use Copernicus GLO-30. [Copernicus DEM](https://registry.opendata.aws/copernicus-dem/)

Changing the ice grid from 128 m to 64 m at a 0.25-year step gives a 1.81 m mean change on land and 0.089 km² of shoreline disagreement. A postglacial rockfall pass conserved volume. The unrestricted control piled 311 m into isolated cells. Limiting transport by available debris lowered that to 241 m and only reduced incised density to 1.61 km/km². These are rejected controls. Their strongest deposits are still implausible for the prototype.

## Reproduce

Use the existing game samples, the 500-year fluvial core and the planet solve described in [PLANET_TOP_SOLVE.md](../PLANET_TOP_SOLVE.md). Set `planet_samples` to the directory containing `planet-206.f32` and `planet-206.json`. Set the grid argument to `412` for the finer planet sample.

```sh
oracle_python=/private/tmp/spherecraft-oracle-env/bin/python
fine=/private/tmp/spherecraft-oracle-fine
handoff=/private/tmp/spherecraft-cascade-handoff
reference=/private/tmp/spherecraft-convergence-full/coupled-16-500.npz
reference_sample=/private/tmp/spherecraft-floors-16-matched/lakes.f32
run=/private/tmp/spherecraft-watershed-repro

for pitch in 8 16; do
    "$oracle_python" -B tools/valley-lab/oracle/watershed_teacher.py "$fine/lakes.f32" "$handoff/lakes.json" "$run/lakes-$pitch" \
        --archive "$reference" --archive-core-sample "$reference_sample" --kind retreat \
        --spacing "$pitch" --river-field-input --natural-pitch 4 --feeder-flow .09 --fit-bank-stage
    node tools/valley-lab/oracle/river_field_reference.mjs "$run/lakes-$pitch"
done
node tools/valley-lab/oracle/render.mjs "$run/lakes-8" "$run/lake-frames" proto productionBed

node tools/planet-solve/run.mjs "$planet_samples" 206 "$run/planet" --erode 20 --K .000012 --gorge .5 \
    --youth .95 --maxcut 400 --channel 10 --pluvial .1 --fine-sills "$fine/lowland.f32"
node tools/planet-solve/handoff.mjs "$planet_samples" "$run/planet" "$fine" "$run/handoff"
"$oracle_python" -B tools/valley-lab/oracle/basin_water.py "$fine/lowland.f32" "$handoff/lowland.json" "$run/lowland" \
    --inflow-handoff "$run/handoff/lowland.json" --river-field-input
node tools/valley-lab/oracle/river_field_reference.mjs "$run/lowland"
node tools/valley-lab/oracle/render.mjs "$run/lowland" "$run/lowland-frames" proto productionBed

"$oracle_python" -B tools/valley-lab/oracle/glacial_teacher.py "$fine/coast.f32" "$run/coast" \
    --grid 128 --step .125 --erosion .42 --antecedent /private/tmp/spherecraft-floors-runs/coast.npz
node tools/valley-lab/oracle/render.mjs "$run/coast" "$run/coast-frames" proto glacial
```

These runs are research candidates. Production and corpus acceptance remain open for visual quality and coverage across climates, independent basin boundaries, globe radii and seeds. Neural training is pending that reference.

## Spawn comparison

The warm lake district now has three independent 16.4 km reference crops from the Beni, Alto Madre de Dios and Huallaga. The comparison uses the game's terrain material renderer and matches the 4.3 km hillshade extent, ground-view lens, distance and clearance. The reference channels measure 154–249 m wide. Ratios derived from channel width accompany the metric terrain measurements. [Blind pairs](spawn.html) · [Copernicus GLO-30](https://registry.opendata.aws/copernicus-dem/) · [JRC Global Surface Water](https://global-surface-water.appspot.com/download)

The current terrain trial advances the 49.2 km regional rock surface on an irregular mesh and passes its change in relief to the fine watershed. The main river rises inside the local catchment. The corrected planet graph supplies a separate 6.11 m³/s throughflow through the north of the map. The wet-season solve holds the authored lake beds and stages and shares downstream paths where their outlets converge. A separate stage and discharge test covers the 2 m game bed. [Trial history and failures](../neural_terrain_lab/EXPLORATION_LOG.md#13-spawn-site-visual-gate)

The 16 m refinement passes its timestep check. Independent nested valley solves agree to 0.42 m mean when supplied with the same enclosing spill survey. In the older 64 m growth trial, halving the timestep changes the regional surface by 9.30 m mean. The newer two-scale history has separate checks. The 128 m prehistory at 500 versus 250 years changes by 0.77 m mean with .979 one-cell channel F1. The 64 m continuation from a common parent at 1,000 versus 500 years changes by 0.019 m mean with .998 one-cell F1. The gallery remains a working comparison while the regional appearance and outlet grade are evaluated.

The faulted control also tests sparse routing ownership over two independent source windows. Routings made separately at 16.4 and 24.6 km disagree by 7.52 m at the worst shared wet sample. Passing the 24.6 km reach geometry and stages to both windows gives 0.007 m maximum terrain difference and identical wet coverage and stages in the central 8.2 km. The comparison measures independent valley shaping with a shared drainage authority. The script takes the two native samples, the larger solve's `stations.json`, the 64 m regional bake and the enclosing spill sample. [Window comparison script](../tools/valley-lab/oracle/spawn_handoff_check.py)

At the lake approaches, the bed-free floor already contained the visible rock ring. A gradual shore budget removes it before the 2 m river-field bake. The matched camera files produced by the bake use the names `productionBed-comparison-1` through `productionBed-comparison-3`. The offline stage probe also records whether a dry centre is outside the channel, above its water, or missing a page. The lab keeps these choices separate from the game preview.

The wider spawn solve can retain the same coarse river by cell ID and trace the original local headwater by world coordinates. At a compatible junction the larger river owns the shared downstream stage. A survey found one case where the lake-bound parent crosscut an open valley that drained more than 17 m below the lake. The grade audit tries a separate approach to the lake, then follows the lower valley if the approach is blocked. Runoff is accumulated once on the resulting receivers. The field check probes cross-sections of the actual 2 m bake for continuous wet paths and uphill transitions. [Trial measurements](../neural_terrain_lab/EXPLORATION_LOG.md#13-spawn-site-visual-gate)

The matched 16.4 km watershed connects eight surveyed lakes and clears all 28,424 cross-sections. Its two overlapping windows use the same reach registry and agree on all shared water stages and channel coverage. A separate 32.8 km survey connects 24 lake outlets and carries 8.95 m³/s through its east boundary. The tighter parent spline stays within 14.4 m of its 16 m routing stations, reducing its baked length from 49.1 to 33.8 km. The final wider bake clears all 74,664 cross-sections with the corrected outlet routes and one shallow bed correction. With its shared routing registry, the 16.4 and 32.8 km terrain windows agree to floating-point rounding on 263,169 common interior heights and give identical stages and wet coverage.

Shore surveys are sparse, offset samples from the same game's terrain. For lake 6 in the larger survey, collect a 256 m patch at 2 m spacing with the same large lake table, then pass its output as `--shore-survey` when exporting the bed-free field. The export checks the raw terrain, authored height, level and containment on shared native samples before using the fine shoreline. The bake keeps the existing native water and uses the survey only within the patch.

```sh
node tools/valley-lab/collect.mjs "$spawn/shore-lake6" lakes 129 2 \
    --origin=-6176,11456 --table-width 32768
```

The 2 m bed can also be checked with Landlab on a single open reach. The check uses the sampled terrain and baked boundary stages, reports water balance and compares the measured flow with the planned discharge at both ends. It can sweep upstream head separately when testing a flat or backwater reach. [Reach hydraulics script](../tools/valley-lab/oracle/reach_hydraulics.py)

The latest 16.4 km comparison uses grouped alluvial bends, sediment on connected low banks, and a separate excavation limit on relocated tributaries. Its 2 m field keeps a downhill wet path through all 34,724 checked sections and holds all 8,688 authored wet beds and levels. The deepest sampled local bed cut is 10.87 m. One centreline probe rises by more than 4 cm, with a downhill path beside it. The narrow candidate covers eight lakes and 99 mapped paths at the mountain front. Its meander variation and massif shape still need visual review against the real reference crops.

`--graded-lake-containment` grades the dry edge of an authored lake's protected basin. It preserves the hard elevation bound within the basin and the ground and stage of the wet lake. On the dry side it grades the elevation down into the surrounding land and leaves the solved watercourses clear. This removes a bank-coloured stripe in the floodplain before the fine river field is drawn. Replay the independent window test with the same containment option and reach registry.

For the cut-limited comparison, pass the weathered fault precursor through 1.2 Myr of debris scour on the 64 m mesh, at 800-year steps. Halving its timestep changes the regional surface by .012 m mean. Use `--kind alluvial --continuous-bends --bend-reach-variation .56 --bankfull-ratio 3.2 --bend-span 13.5 --upstream-skew .2 --lateral-migration 1.42` in the fine solve. Keep `--point-bars --soft-trunk-banks --stage-linked-deposition --confluence-cut-limit 8 --graded-lake-containment` with the shared-bed grade bake. The earlier and wider comparisons retain their own settings and route registries.

### Reproduce the working comparison

Set `spawn` to the experiment directory. Use the authored 49.2 km, 64 m sample for `coarse` and the 16.4 km, 16 m sample for `core`. The 20.5 km `spill` sample shares their projection. Use the fine-saddle option when creating the planet graph for the handoff. Reference filenames and crop coordinates are declared in [spawn_reference.py](../tools/valley-lab/oracle/spawn_reference.py).

```sh
"$oracle_python" -B tools/valley-lab/oracle/spawn_massif.py "$coarse" "$spawn/regional.npz" \
    --kind growth-irregular --years 12000000 --step 8000 --rebound .68
"$oracle_python" -B tools/valley-lab/oracle/spawn_massif.py "$coarse" "$spawn/talus.npz" \
    --kind talus-routed --from-bake "$spawn/regional.npz" --years 42000 --step 625
"$oracle_python" -B tools/valley-lab/oracle/watershed_teacher.py "$core" "$spawn/handoff/lakes.json" "$spawn/teacher" \
    --kind belted --local-trunk --include-parent --regional-bake "$spawn/talus.npz" --spill-domain "$spill" \
    --view-width 16384 --spacing 16 --feeder-flow .045 --fit-bank-stage --natural-banks \
    --lake-outlets native --wet-season --connect-gullies --close-views --river-field-input --natural-pitch 4
node tools/valley-lab/oracle/river_field_reference.mjs "$spawn/teacher"
"$oracle_python" -B tools/valley-lab/oracle/spawn_reference.py "$dem_tiles" "${core%.f32}.json" "$spawn/earth"
"$oracle_python" -B tools/valley-lab/oracle/spawn_scores.py "$spawn/teacher" \
    --reference-manifest "$spawn/earth/metrics.json" --output "$spawn/gate.json"
node tools/valley-lab/oracle/render.mjs "$spawn/teacher" "$spawn/teacher-frames" \
    productionBed-comparison-1 productionBed-comparison-2 productionBed-comparison-3
node tools/valley-lab/oracle/render.mjs "$spawn/earth" "$spawn/earth-frames" beni madre huallaga
"$oracle_python" -B tools/valley-lab/oracle/spawn_review.py "$spawn/teacher-frames" "$spawn/earth-frames" \
    "$spawn/comparison" --candidate-prefix productionBed-comparison
```
